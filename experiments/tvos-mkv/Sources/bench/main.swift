import AetherCandidate
import AVFoundation
import Foundation
import MkvTrial
import OfflineCore
import OfflineEngine

/// bench trouble MODE FILE           a failure on purpose behind tools/trouble.mjs, and the way back
/// bench redirect MODE FILE          what the candidate itself sends to another server
/// bench formats FILE...             which way each file goes, and whether picture and time move
/// bench cycles ROUTE FILE COUNT     opening, ten quick moves and closing, over and over; memory at the end of each
/// bench ROUTE FILE STARTS SEEKS WATCH_SECONDS   with ATV_SERVER, ATV_COOKIES (a file) and BENCH_OUT (a file of JSON lines).
/// ROUTE is usual or candidate. A frame counts once its own number is read from the picture the player gives out.
struct Kept: SessionStore {
    let cookies: [String: String]
    func load(_ base: String) -> [String: String] { cookies }
    func save(_ base: String, _ cookies: [String: String]) {}
}

@MainActor final class Eye {
    private var output: AVPlayerItemVideoOutput?
    private weak var item: AVPlayerItem?
    /// The number of the newest frame, when there is one not seen before.
    func look(_ player: AVPlayer?) -> Int? {
        guard let now = player?.currentItem else { return nil }
        if now !== item {
            let made = AVPlayerItemVideoOutput(pixelBufferAttributes: [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange])
            now.add(made)
            (item, output) = (now, made)
        }
        guard let output else { return nil }
        let at = now.currentTime()
        guard output.hasNewPixelBuffer(forItemTime: at), let picture = output.copyPixelBuffer(forItemTime: at, itemTimeForDisplay: nil) else { return nil }
        return Self.number(picture)
    }
    static func number(_ picture: CVPixelBuffer) -> Int? {
        CVPixelBufferLockBaseAddress(picture, .readOnly)
        defer { CVPixelBufferUnlockBaseAddress(picture, .readOnly) }
        guard let base = CVPixelBufferGetBaseAddressOfPlane(picture, 0) else { return nil }
        let row = CVPixelBufferGetBytesPerRowOfPlane(picture, 0), side = CVPixelBufferGetWidthOfPlane(picture, 0) / 30
        func bright(_ place: Int) -> Bool { base.load(fromByteOffset: side / 2 * row + place * side + side / 2, as: UInt8.self) > 110 }
        guard bright(13), !bright(14) else { return nil }
        return (0..<13).reduce(0) { $0 | (bright($1) ? 1 << $1 : 0) }
    }
}

@MainActor struct Seat {
    let client: Client, account: Account
    init() async throws {
        let given = ProcessInfo.processInfo.environment
        let pairs = try String(contentsOfFile: given["ATV_COOKIES"]!, encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines).components(separatedBy: "; ").map { $0.split(separator: "=", maxSplits: 1).map(String.init) }
        client = Client(Address(given["ATV_SERVER"]!)!, transport: Web(), store: Kept(cookies: Dictionary(uniqueKeysWithValues: pairs.map { ($0[0], $0[1]) })))
        account = Account(try await client.me())
    }
    func order(_ path: String) async throws -> PlayOrder {
        try await client.forget(["file:" + path])
        let page = TitleModel(client, .file(path), account: account, preferences: Preferences(), Texts("en"))
        var order: PlayOrder?
        page.begin = { order = $0 }
        await page.load()
        page.start()
        while order == nil { try await Task.sleep(for: .milliseconds(5)) }
        return order!
    }
    func make(_ path: String, on: Bool) async throws -> (PlayerModel, TrialEngine, SystemEngine, AetherCandidate) {
        let system = SystemEngine(), aether = try AetherCandidate(), usual = SystemEngine.capabilities()
        system.player.isMuted = true
        aether.inner.volume = 0
        let engine = TrialEngine(usual: system, candidate: aether, rules: TrialRules(isOn: on, files: [path]), both: AetherCandidate.capabilities(over: usual))
        engine.tells = { print("  tells:", $0, $1.values.sorted().joined(separator: " ")) }
        let player = PlayerModel(client, engine, try await order(path), preferences: Preferences(), Texts("en"), capabilities: usual)
        player.detour = engine
        return (player, engine, system, aether)
    }
}

func say(_ words: String) async -> String {
    let base = ProcessInfo.processInfo.environment["ATV_SERVER"]!
    return (try? await URLSession.shared.data(from: URL(string: base + words)!)).map { String(decoding: $0.0, as: UTF8.self) } ?? "no answer"
}

@MainActor func trouble(_ mode: String, _ path: String) async throws {
    _ = await say("/__arm/none")
    let (player, engine, system, aether) = try await Seat().make(path, on: true), eye = Eye(), clock = { ProcessInfo.processInfo.systemUptime }
    await player.start()
    let begun = clock()
    while player.position < 2.5, clock() - begun < 15 { try await Task.sleep(for: .milliseconds(20)) }
    print("\(mode): plays on \(engine.owner.rawValue) at \(player.position)")
    _ = await say("/__arm/" + mode)
    let from = clock()
    player.seek(120)
    var report = "", gone: Double?, back: (Double, Double)?
    while clock() - from < 45, player.trouble == nil, back == nil {
        if gone == nil, engine.owner == .usual { gone = clock() - from; report = await say("/__report"); _ = await say("/__arm/none") }
        if let number = eye.look(engine.owner == .candidate ? aether.inner.currentAVPlayer : system.player), abs(Double(number) / 24 - 120) < 3 { back = (clock() - from, Double(number) / 24) }
        try await Task.sleep(for: .milliseconds(4))
    }
    print("  left the candidate after \(gone ?? -1) s, picture after \(back?.0 ?? -1) s at \(back?.1 ?? -1) s (asked 120), on \(engine.owner.rawValue), mode \(player.descriptor["mode"].string ?? ""), trouble \(player.trouble.map { "\($0)" } ?? "none"), candidate state \(aether.inner.state), its player \(aether.inner.currentAVPlayer == nil ? "gone" : "there, rate \(aether.inner.currentAVPlayer!.rate)")")
    var pairs: [String] = []
    for _ in 0..<700 {
        if let number = eye.look(system.player), pairs.count < 4, number % 12 == 0 { pairs.append(String(format: "%.2f/%.2f", Double(number) / 24, player.position)) }
        try await Task.sleep(for: .milliseconds(4))
    }
    print("  then picture/player at", pairs, " while in trouble", report)
    await player.close()
    _ = await say("/__arm/none")
}

@MainActor func redirect(_ mode: String, _ path: String) async throws {
    _ = await say("/__arm/none")
    let seat = try await Seat(), order = try await seat.order(path), one = try AetherCandidate()
    let made = try await seat.client.play(order.source.id, AetherCandidate.capabilities(over: SystemEngine.capabilities()), at: 0)
    _ = await say("/__arm/" + mode)
    var ended = false
    one.happened = { if $0 == .unreadable || $0 == .lost { ended = true } }
    one.open(seat.client.address.url(made["url"].words)!, cookies: seat.client.playerCookies, at: 0, sound: nil, playing: true, picture: true)
    for _ in 0..<300 where !ended { try await Task.sleep(for: .milliseconds(50)) }
    print("\(mode): gave up \(ended), report", await say("/__report"))
    one.close()
    _ = await say("/__arm/none")
    try? await seat.client.stop(made["id"].words)
}

@MainActor func formats(_ paths: [String]) async throws {
    let seat = try await Seat()
    for path in paths {
        let (player, engine, system, aether) = try await seat.make(path, on: true)
        await player.start()
        var output: AVPlayerItemVideoOutput?, on: AVPlayerItem?, frames = 0, size = CGSize.zero
        for _ in 0..<1400 {
            if let item = (engine.owner == .candidate ? aether.inner.currentAVPlayer : system.player)?.currentItem {
                if item !== on { on = item; frames = 0; output = AVPlayerItemVideoOutput(pixelBufferAttributes: nil); item.add(output!) }
                let at = item.currentTime()
                if let output, output.hasNewPixelBuffer(forItemTime: at), output.copyPixelBuffer(forItemTime: at, itemTimeForDisplay: nil) != nil { frames += 1; size = item.presentationSize }
            }
            try await Task.sleep(for: .milliseconds(4))
        }
        print("\(path): \(engine.owner.rawValue), server \(player.descriptor["mode"].string ?? "?") \(player.descriptor["copy"].text ?? ""), route \(engine.owner == .candidate ? aether.route : "-"), at \(String(format: "%.1f", player.position)) s, pictures \(frames), \(Int(size.width))x\(Int(size.height)), sounds \(player.descriptor["audioTracks"].items.count), trouble \(player.trouble.map { "\($0)" } ?? "none")")
        await player.close()
    }
}

func resident() -> Double {
    var facts = task_vm_info_data_t(), count = mach_msg_type_number_t(MemoryLayout<task_vm_info_data_t>.size / MemoryLayout<natural_t>.size)
    _ = withUnsafeMutablePointer(to: &facts) { $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) { task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &count) } }
    return Double(facts.phys_footprint) / 1_048_576
}

@MainActor func cycles(_ route: String, _ path: String, _ count: Int) async throws {
    let seat = try await Seat()
    var memory: [Int] = [], wrong = 0
    final class Weak { weak var one: AnyObject?; init(_ one: AnyObject) { self.one = one } }
    var kept: [String: [Weak]] = [:]
    for _ in 0..<count {
        let (player, engine, system, aether) = try await seat.make(path, on: route == "candidate"), eye = Eye()
        for (name, one) in [("player", player), ("door", engine), ("candidate", aether), ("aether", aether.inner), ("system", system)] as [(String, AnyObject)] { kept[name, default: []].append(Weak(one)) }
        await player.start()
        for place in [30.0, 90, 15, 140, 60, 100, 45, 160, 75, 110] { player.seek(place); try await Task.sleep(for: .milliseconds(60)) }
        var last: Double?
        for _ in 0..<1500 {
            if let number = eye.look(engine.owner == .candidate ? aether.inner.currentAVPlayer : system.player) { last = Double(number) / 24 }
            if let last, abs(last - 110) < 1 { break }
            try await Task.sleep(for: .milliseconds(4))
        }
        if last.map({ abs($0 - 110) >= 1 }) ?? true { wrong += 1; print("  wrong place: picture", last ?? -1, "player says", player.position, "engine", engine.place ?? -1, "owner", engine.owner.rawValue, "rate", aether.inner.currentAVPlayer?.rate ?? -1, "avplayer", aether.inner.currentAVPlayer?.currentTime().seconds ?? -1, "state", aether.inner.state) }
        // Closed in the middle of a move.
        player.seek(20)
        await player.close()
        if ProcessInfo.processInfo.environment["FINAL"] != nil { aether.inner.stop(finalTeardown: true) }
        if player.offersNext || engine.owner != .none || (aether.inner.currentAVPlayer?.rate ?? 0) != 0 || system.player.rate != 0 { print("  something is left behind") }
        try await Task.sleep(for: .milliseconds(300))
        memory.append(Int(resident()))
    }
    try await Task.sleep(for: .seconds(3))
    print("alive after the last one:", kept.mapValues { $0.count { $0.one != nil } }, "MB", Int(resident()))
    print("\(route): \(count) cycles, wrong places \(wrong), MB after each", memory)
}

@MainActor func run() async throws {
    setvbuf(stdout, nil, _IOLBF, 0)
    switch CommandLine.arguments[1] {
    case "trouble": return try await trouble(CommandLine.arguments[2], CommandLine.arguments[3])
    case "formats": return try await formats(Array(CommandLine.arguments.dropFirst(2)))
    case "redirect": return try await redirect(CommandLine.arguments[2], CommandLine.arguments[3])
    case "cycles": return try await cycles(CommandLine.arguments[2], CommandLine.arguments[3], Int(CommandLine.arguments[4])!)
    default: break
    }
    let said = CommandLine.arguments, given = ProcessInfo.processInfo.environment
    let (route, path, starts, seeks, watched) = (said[1], said[2], Int(said[3])!, Int(said[4])!, Double(said[5])!)
    let pairs = try String(contentsOfFile: given["ATV_COOKIES"]!, encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines).components(separatedBy: "; ").map { $0.split(separator: "=", maxSplits: 1).map(String.init) }
    let client = Client(Address(given["ATV_SERVER"]!)!, transport: Web(), store: Kept(cookies: Dictionary(uniqueKeysWithValues: pairs.map { ($0[0], $0[1]) })))
    let account = Account(try await client.me()), file = FileHandle(forWritingAtPath: given["BENCH_OUT"]!)!
    file.seekToEndOfFile()
    func write(_ facts: [String: Any]) { file.write(try! JSONSerialization.data(withJSONObject: facts.merging(["route": route, "file": path]) { $1 }, options: .sortedKeys) + Data("\n".utf8)) }
    let clock = { ProcessInfo.processInfo.systemUptime }

    for start in 1...starts {
        try await client.forget(["file:" + path])
        let page = TitleModel(client, .file(path), account: account, preferences: Preferences(), Texts("en"))
        var order: PlayOrder?
        page.begin = { order = $0 }
        await page.load()
        page.start()
        while order == nil { try await Task.sleep(for: .milliseconds(5)) }
        let system = SystemEngine(), aether = try AetherCandidate(), eye = Eye()
        system.player.isMuted = true
        aether.inner.volume = 0
        let usual = SystemEngine.capabilities()
        let engine = TrialEngine(usual: system, candidate: aether, rules: TrialRules(isOn: route == "candidate", files: [path]), both: AetherCandidate.capabilities(over: usual))
        var notes: [String] = []
        engine.tells = { notes.append($0 + " " + $1.values.sorted().joined(separator: " ")) }
        let player = PlayerModel(client, engine, order!, preferences: Preferences(), Texts("en"), capabilities: usual)
        player.detour = engine
        func screen() -> AVPlayer? { engine.owner == .candidate ? aether.inner.currentAVPlayer : system.player }
        /// Until a frame within a second of `place` is on; its number and how long it took.
        func sees(_ place: Double, since: Double, _ limit: Double = 30) async -> (ms: Double, off: Double)? {
            while clock() - since < limit, player.trouble == nil {
                if let number = eye.look(screen()), abs(Double(number) / 24 - place) < 1 { return ((clock() - since) * 1000, (Double(number) / 24 - place) * 1000) }
                try? await Task.sleep(for: .milliseconds(4))
            }
            return nil
        }
        let began = Date().timeIntervalSince1970 * 1000, from = clock()
        let going = Task { await player.start() }
        var early: [String] = []
        let first: (ms: Double, off: Double)? = await { while clock() - from < 12, player.trouble == nil {
            if let number = eye.look(screen()) { return ((clock() - from) * 1000, Double(number) / 24 * 1000) }
            if early.count < 40, let item = screen()?.currentItem { let line = "\(item.status.rawValue) \(item.currentTime().seconds) \(screen()!.rate)"; if early.last?.hasPrefix(line) != true { early.append(line + " @\(Int((clock() - from) * 1000))") } }
            try? await Task.sleep(for: .milliseconds(4))
        }; return nil }()
        if given["BENCH_TALK"] != nil { print(early.prefix(12).joined(separator: "\n")) }
        await going.value
        if given["BENCH_TALK"] != nil {
            var last = -1
            while clock() - from < 5 {
                if let number = eye.look(screen()) { if number != last + 1 { print("frame \(number) = \(Double(number) / 24) s, item \(screen()?.currentTime().seconds ?? -1), player says \(player.position), rate \(screen()?.rate ?? -1) @\(Int((clock() - from) * 1000))") }; last = number }
                try? await Task.sleep(for: .milliseconds(4))
            }
            print("then frame \(last), player says \(player.position), streamStart \(player.descriptor["streamStart"].double ?? -1), offset \(player.descriptor["offset"].double ?? -1)")
        }
        write(["kind": "start", "run": start, "t": began, "ms": first?.ms ?? NSNull(), "off": first?.off ?? NSNull(), "owner": engine.owner.rawValue, "mode": player.descriptor["mode"].string ?? "",
               "copy": String(decoding: player.descriptor["copy"].data, as: UTF8.self), "how": engine.owner == .candidate ? aether.route : "", "notes": notes, "trouble": player.trouble.map { "\($0)" } ?? ""])
        try? await Task.sleep(for: .seconds(1.5))
        // The same places in every run, forwards and back.
        let places = [60.0, 20, 120, 90, 150, 45, 135, 75, 165, 30, 105, 10, 80, 140, 50, 170, 35, 100, 65, 125]
        for number in 0..<seeks {
            let place = places[number % places.count] + Double(start) * 0.7, at = clock()
            player.seek(place)
            let seen = await sees(place, since: at)
            write(["kind": "seek", "run": start, "to": place, "ms": seen?.ms ?? NSNull(), "off": seen?.off ?? NSNull(), "owner": engine.owner.rawValue])
            try? await Task.sleep(for: .milliseconds(300))
        }
        if watched > 0 {
            var last = -1, missed = 0, shown = 0, stood = 0.0, seen = clock(), use = rusage()
            getrusage(RUSAGE_SELF, &use)
            let busy = { (one: rusage) in Double(one.ru_utime.tv_sec + one.ru_stime.tv_sec) + Double(one.ru_utime.tv_usec + one.ru_stime.tv_usec) / 1e6 }
            let before = busy(use), end = clock() + watched
            while clock() < end, player.position < player.duration - 1 {
                if let number = eye.look(screen()), number != last {
                    if last >= 0, number > last { missed += number - last - 1 }
                    (last, shown, stood, seen) = (number, shown + 1, max(stood, clock() - seen), clock())
                }
                try? await Task.sleep(for: .milliseconds(4))
            }
            getrusage(RUSAGE_SELF, &use)
            write(["kind": "watch", "run": start, "seconds": watched, "shown": shown, "missed": missed, "longest_ms": stood * 1000, "cpu": busy(use) - before, "peak_mb": use.ru_maxrss / 1_048_576, "at": player.position, "owner": engine.owner.rawValue])
        }
        let left = player.position
        await player.close()
        await page.refresh()
        write(["kind": "close", "run": start, "t": Date().timeIntervalSince1970 * 1000, "left": left, "kept": page.resume?.position ?? NSNull()])
        try? await Task.sleep(for: .milliseconds(700))
    }
}

Task { @MainActor in
    do { try await run(); exit(0) } catch { print("bench failed:", error); exit(1) }
}
RunLoop.main.run()
