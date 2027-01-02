import OfflinePhone
import SwiftUI

@MainActor
final class FrameCoordinator: ObservableObject {
    private weak var entrance: Entrance?
    private weak var shownBrowser: WebBrowser?
    private var held = false
    private var waiting: Session?
    private var busy = false
    private var checking = false
    private var checkAgain = false
    private var retry: Task<Void, Never>?

    init(entrance: Entrance) {
        self.entrance = entrance
    }

    func show(_ browser: WebBrowser, shown: Bool) {
        guard shown else { return }
        shownBrowser = browser
        if browser.cover == .player {
            waiting = nil
            busy = false
            retry?.cancel()
            setHeld(true)
        } else if busy || checking {
            requestCheck()
        } else {
            setHeld(false)
        }
    }

    func retire(_ browser: WebBrowser) {
        guard shownBrowser === browser else { return }
        shownBrowser = nil
        waiting = nil
        busy = false
        retry?.cancel()
        retry = nil
        setHeld(false)
    }

    func coverChanged(for browser: WebBrowser) {
        guard shownBrowser === browser else { return }
        if browser.cover == .player {
            waiting = nil
            busy = false
            retry?.cancel()
            retry = nil
            setHeld(true)
        } else if busy || checking {
            requestCheck()
        } else {
            setHeld(false)
        }
    }

    func ready(_ session: Session) {
        guard let entrance, entrance.arriving === session else { return }
        waiting = session
        busy = false
        retry?.cancel()
        retry = nil
        if shownBrowser?.cover == .player {
            setHeld(true)
        } else {
            requestCheck()
        }
    }

    func failed(_ session: Session) {
        guard entrance?.arriving === session else { return }
        entrance?.failed(session)
    }

    private func requestCheck() {
        guard let browser = shownBrowser else { return }
        if checking {
            checkAgain = true
            return
        }
        guard browser.cover != .player else {
            waiting = nil
            setHeld(true)
            return
        }
        checking = true
        let target = waiting
        Task { @MainActor [weak self, weak browser] in
            let answer = await browser?.asksToLeave() ?? .free
            guard let self else { return }
            self.checked(answer, target: target, browser: browser)
        }
    }

    private func checked(_ answer: PageLeave, target: Session?, browser: WebBrowser?) {
        checking = false
        guard let browser, shownBrowser === browser else {
            checkAgain = false
            return
        }
        let live = (waiting ?? target).map { entrance?.arriving === $0 } ?? false
        if browser.cover == .player {
            waiting = nil
            busy = false
            retry?.cancel()
            retry = nil
            setHeld(true)
        } else if checkAgain, live || busy {
            // Something opened or closed while the page was answering.
            checkAgain = false
            requestCheck()
            return
        } else if answer.busy, live || busy {
            waiting = nil
            busy = true
            setHeld(true)
            scheduleRetry()
        } else {
            let wasBusy = busy
            let waiting = waiting ?? target
            self.waiting = nil
            busy = false
            retry?.cancel()
            retry = nil
            if let waiting, entrance?.arriving === waiting {
                setHeld(false)
                entrance?.arrived(waiting, stand: answer.stand)
            } else if wasBusy {
                setHeld(false)
            }
        }
        checkAgain = false
    }

    private func scheduleRetry() {
        retry?.cancel()
        retry = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(10)) } catch { return }
            guard let self, !Task.isCancelled, self.busy else { return }
            self.requestCheck()
        }
    }

    private func setHeld(_ value: Bool) {
        guard held != value else { return }
        held = value
        entrance?.held(value)
    }
}
