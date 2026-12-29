import Foundation
import OfflineCore
import XCTest
@testable import OfflinePhone

@MainActor
final class DisplayLightTests: XCTestCase {
    @MainActor private final class Carrier: PocketCarrier {
        var told: ((String, PocketNews) -> Void)?
        var stopped: [String] = []

        func carry(_ id: String, _ request: URLRequest, resume: Bool) {}

        func stop(_ id: String) { stopped.append(id) }
        func carried() async -> [String: Bool] { [:] }
    }

    @MainActor private final class Clock {
        var now = Date(timeIntervalSince1970: 1_800_000_000)
        private(set) var sleeps: [Date] = []
        private(set) var wakes = 0
        private var waiting: [UUID: (until: Date, continuation: CheckedContinuation<Void, Error>)] = [:]

        func sleep(until: Date) async throws {
            sleeps.append(until)
            guard until > now else {
                wakes += 1
                return
            }
            let id = UUID()
            try await withTaskCancellationHandler(operation: {
                try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                    if Task.isCancelled {
                        continuation.resume(throwing: CancellationError())
                    } else {
                        waiting[id] = (until, continuation)
                    }
                }
            }, onCancel: {
                Task { @MainActor [weak self] in self?.cancel(id) }
            })
            wakes += 1
        }

        func advance(by seconds: TimeInterval) async {
            now += seconds
            for (id, wait) in waiting where wait.until <= now {
                waiting[id] = nil
                wait.continuation.resume()
            }
            await settle()
        }

        func settle() async {
            for _ in 0..<20 { await Task.yield() }
        }

        private func cancel(_ id: UUID) {
            waiting.removeValue(forKey: id)?.continuation.resume(throwing: CancellationError())
        }
    }

    @MainActor private final class Light {
        private(set) var isOn = false
        private(set) var changes: [Bool] = []

        func set(_ on: Bool) {
            isOn = on
            changes.append(on)
        }
    }

    @MainActor private final class Rig {
        let root: URL
        let store: PocketStore
        let carrier = Carrier()
        let clock: Clock
        let keeper: PocketKeeper
        let light = Light()
        let title: PocketTitle
        let task: Task<Void, Never>

        init(clock: Clock, staysLit: Bool, bytes: Bool) {
            self.clock = clock
            root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
            store = PocketStore(root, server: "http://tv.test:8090", account: "ada")
            store.write("account", ["username": "ada"])
            var title = PocketTitle(path: "Films/Film.mp4", addedAt: "2026-01-01T00:00:00.000Z")
            title.state = .loading
            title["size"] = 100
            store.put(title)
            self.title = title
            keeper = PocketKeeper(makeClient(FakeServer()), store, carrier: carrier, look: { _ in nil },
                                  room: { PocketKeeper.spare + 10_000 }, now: { clock.now })
            if staysLit { keeper.stayLit(true) }
            if bytes { carrier.told?(title.id, .received(1, of: nil)) }
            let light = self.light, clock = self.clock
            let ownKeeper = keeper
            let display = DisplayLight(ownKeeper, setLight: { light.set($0) },
                                       sleepUntil: { try await clock.sleep(until: $0) })
            task = Task { @MainActor in await display.run() }
        }

        func stop() async {
            keeper.retire()
            task.cancel()
            await task.value
            try? FileManager.default.removeItem(at: root)
        }
    }

    func testTheLightFollowsWantedLoadingAndRecentBytes() async {
        let clock = Clock()
        let rig = Rig(clock: clock, staysLit: false, bytes: true)
        defer { rig.keeper.retire() }
        await clock.settle()
        XCTAssertFalse(rig.light.isOn)
        XCTAssertTrue(clock.sleeps.isEmpty)

        rig.keeper.stayLit(true)
        await until("the light comes on") { rig.light.isOn }
        XCTAssertEqual(clock.sleeps, [clock.now.addingTimeInterval(PocketKeeper.litFor)])

        await clock.advance(by: PocketKeeper.litFor - 0.001)
        XCTAssertTrue(rig.light.isOn)
        await clock.advance(by: 0.001)
        await until("the deadline turns it off") { !rig.light.isOn }

        rig.carrier.told?(rig.title.id, .received(2, of: nil))
        await until("bytes after a stall turn it on") { rig.light.isOn }
        await clock.advance(by: PocketKeeper.litFor)
        await until("the new deadline turns it off") { !rig.light.isOn }
        rig.task.cancel()
        await rig.task.value
        try? FileManager.default.removeItem(at: rig.root)
    }

    func testBytesWhileLitWakeNoMoreThanOncePerPeriod() async {
        let clock = Clock()
        let rig = Rig(clock: clock, staysLit: true, bytes: true)
        defer { rig.keeper.retire() }
        for byte in 2...61 {
            await clock.advance(by: 10)
            rig.carrier.told?(rig.title.id, .received(byte, of: nil))
            await clock.settle()
        }

        XCTAssertTrue(rig.light.isOn)
        XCTAssertLessThanOrEqual(clock.wakes, 5)
        rig.task.cancel()
        await rig.task.value
        try? FileManager.default.removeItem(at: rig.root)
    }

    func testAByteWhileLitMovesTheOffMomentWithoutWakingForTheByte() async {
        let clock = Clock()
        let rig = Rig(clock: clock, staysLit: true, bytes: true)
        defer { rig.keeper.retire() }
        await until("the first deadline is set") { clock.sleeps.count == 1 }

        await clock.advance(by: 60)
        rig.carrier.told?(rig.title.id, .received(2, of: nil))
        await clock.settle()
        XCTAssertEqual(clock.wakes, 0, "the byte itself wakes nothing")
        await clock.advance(by: 60)
        XCTAssertTrue(rig.light.isOn)
        await clock.advance(by: 60)
        await until("it goes off exactly when the later byte is too old") { !rig.light.isOn }
        XCTAssertEqual(clock.wakes, 2)
        rig.task.cancel()
        await rig.task.value
        try? FileManager.default.removeItem(at: rig.root)
    }

    func testAnHourOfNothingSleepsOnceAfterTheLightGoesOff() async {
        let clock = Clock()
        let rig = Rig(clock: clock, staysLit: true, bytes: true)
        defer { rig.keeper.retire() }
        await until("the first deadline is set") { clock.sleeps.count == 1 }
        await clock.advance(by: PocketKeeper.litFor)
        await until("the light goes off") { !rig.light.isOn }
        let wakes = clock.wakes

        await clock.advance(by: 60 * 60)
        await clock.settle()

        XCTAssertEqual(wakes, 1)
        XCTAssertEqual(clock.wakes, wakes)
        XCTAssertEqual(clock.sleeps.count, 1)
        rig.task.cancel()
        await rig.task.value
        try? FileManager.default.removeItem(at: rig.root)
    }

    func testThePersonEndingTheTransferOrSessionTurnsItOff() async {
        let clock = Clock()
        let person = Rig(clock: clock, staysLit: true, bytes: true)
        await until("the light comes on") { person.light.isOn }
        person.keeper.stayLit(false)
        await until("the person turns it off") { !person.light.isOn }
        person.task.cancel()
        await person.task.value
        try? FileManager.default.removeItem(at: person.root)

        let ended = Rig(clock: Clock(), staysLit: true, bytes: true)
        await until("the second light comes on") { ended.light.isOn }
        ended.keeper.remove(ended.title.id)
        await until("cancelling the transfer turns it off") { !ended.light.isOn }
        XCTAssertEqual(ended.carrier.stopped, [ended.title.id])
        ended.task.cancel()
        await ended.task.value
        try? FileManager.default.removeItem(at: ended.root)

        let finished = Rig(clock: Clock(), staysLit: true, bytes: true)
        await until("the third light comes on") { finished.light.isOn }
        let arrived = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        try? Data([1]).write(to: arrived)
        finished.carrier.told?(finished.title.id, .arrived(arrived, status: 200, length: 1))
        await until("finishing the transfer turns it off") { !finished.light.isOn }
        finished.task.cancel()
        await finished.task.value
        try? FileManager.default.removeItem(at: finished.root)

        let retired = Rig(clock: Clock(), staysLit: true, bytes: true)
        await until("the fourth light comes on") { retired.light.isOn }
        retired.keeper.retire()
        await until("the session ending turns it off") { !retired.light.isOn }
        retired.task.cancel()
        await retired.task.value
        try? FileManager.default.removeItem(at: retired.root)
    }

    func testAPageThatLeavesDoesNotSwitchTheLightOffUnderTheNext() {
        let light = Light(), shared = SharedLight { light.set($0) }, old = UUID(), new = UUID()
        shared.set(true, for: old)
        shared.set(true, for: new)
        shared.set(false, for: old)
        XCTAssertTrue(light.isOn)
        shared.set(false, for: new)
        XCTAssertFalse(light.isOn)
    }

    func testTheTaskTurnsTheLightOffWhenItIsCancelled() async {
        let clock = Clock()
        let rig = Rig(clock: clock, staysLit: true, bytes: true)
        await until("the light comes on") { rig.light.isOn }

        rig.task.cancel()
        await rig.task.value

        XCTAssertFalse(rig.light.isOn)
        rig.keeper.retire()
        try? FileManager.default.removeItem(at: rig.root)
    }

    func testChangesInOneTurnUseTheFinalValue() async {
        let clock = Clock()
        let rig = Rig(clock: clock, staysLit: true, bytes: true)
        defer { rig.keeper.retire() }
        await until("the light comes on") { rig.light.isOn }

        rig.keeper.stayLit(false)
        rig.keeper.stayLit(true)
        await clock.settle()
        XCTAssertTrue(rig.light.isOn, "a change between registrations keeps the later wish")

        rig.keeper.stayLit(false)
        rig.keeper.stayLit(true)
        rig.keeper.stayLit(false)
        await until("the final wish wins") { !rig.light.isOn }
        rig.task.cancel()
        await rig.task.value
        try? FileManager.default.removeItem(at: rig.root)
    }
}
