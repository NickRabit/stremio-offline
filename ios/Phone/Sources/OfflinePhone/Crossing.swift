import Foundation

struct Crossing {
    enum Wish: Equatable, Sendable {
        case nothing
        case offerDevice
        case goToDevice
        case offerServer
        case goToServer
    }

    enum Shown: Equatable, Sendable {
        case server
        case device
    }

    static let pathWait: Duration = .seconds(2)
    static let serverWait: Duration = .seconds(30)

    private let missingPathFor: Duration
    private let silentServerFor: Duration
    private var pathIsThere = true
    private var isActive = true
    private var isHeld = false
    private var hasSomethingToOpen: Bool
    private var shown: Shown
    private var choseOfflineByHand = false
    private var returningByHand = false
    private var missingSince: ContinuousClock.Instant?
    private var outageSince: ContinuousClock.Instant?
    private var serverVerified = false
    private var serverRefused = false
    private var mustObserveAgain = false

    private(set) var wish: Wish = .nothing
    private(set) var nextLook: ContinuousClock.Instant?

    init(pathWait: Duration = Crossing.pathWait, serverWait: Duration = Crossing.serverWait,
         opens: Bool = false, shown: Shown = .server) {
        missingPathFor = pathWait
        silentServerFor = serverWait
        hasSomethingToOpen = opens
        self.shown = shown
    }

    mutating func path(isThere: Bool, at now: ContinuousClock.Instant) {
        pathIsThere = isThere
        if isThere {
            missingSince = nil
        } else {
            serverVerified = false
            if missingSince == nil { missingSince = now }
            if isActive { mustObserveAgain = false }
        }
        settle(at: now)
    }

    mutating func network(isThere: Bool, at now: ContinuousClock.Instant) {
        guard pathIsThere == isThere else { return path(isThere: isThere, at: now) }
        if !isThere, isActive { mustObserveAgain = false }
        serverVerified = false
        serverRefused = false
        settle(at: now)
    }

    mutating func probeFailed(at now: ContinuousClock.Instant) {
        serverVerified = false
        serverRefused = false
        if outageSince == nil { outageSince = now }
        if isActive { mustObserveAgain = false }
        settle(at: now)
    }

    mutating func failed(at now: ContinuousClock.Instant) {
        probeFailed(at: now)
    }

    mutating func probeVerified(at now: ContinuousClock.Instant) {
        serverVerified = true
        serverRefused = false
        outageSince = nil
        mustObserveAgain = false
        settle(at: now)
    }

    mutating func verified(at now: ContinuousClock.Instant) {
        probeVerified(at: now)
    }

    mutating func probeRefused(at now: ContinuousClock.Instant) {
        serverVerified = false
        serverRefused = true
        outageSince = nil
        mustObserveAgain = false
        settle(at: now)
    }

    mutating func choseOffline(at now: ContinuousClock.Instant) {
        choseOfflineByHand = true
        returningByHand = false
        settle(at: now)
    }

    mutating func asksBack(at now: ContinuousClock.Instant) {
        choseOfflineByHand = false
        returningByHand = true
        settle(at: now)
    }

    mutating func pageHeld(_ value: Bool, at now: ContinuousClock.Instant) {
        isHeld = value
        settle(at: now)
    }

    mutating func held(_ value: Bool, at now: ContinuousClock.Instant) {
        pageHeld(value, at: now)
    }

    mutating func showing(_ value: Shown, at now: ContinuousClock.Instant) {
        shown = value
        switch value {
        case .server:
            choseOfflineByHand = false
            returningByHand = false
            serverVerified = true
            serverRefused = false
            outageSince = nil
            missingSince = nil
        case .device:
            serverVerified = false
            serverRefused = false
            outageSince = nil
        }
        settle(at: now)
    }

    mutating func hasSomething(toOpen value: Bool, at now: ContinuousClock.Instant) {
        hasSomethingToOpen = value
        if !value {
            missingSince = nil
            outageSince = nil
            serverVerified = false
            serverRefused = false
        }
        settle(at: now)
    }

    mutating func active(_ value: Bool, at now: ContinuousClock.Instant) {
        if !value {
            mustObserveAgain = true
            isActive = false
            serverVerified = false
            serverRefused = false
        } else {
            isActive = true
        }
        settle(at: now)
    }

    mutating func look(at now: ContinuousClock.Instant) {
        settle(at: now)
    }

    var offersOfflineByHand: Bool { choseOfflineByHand }

    private mutating func settle(at now: ContinuousClock.Instant) {
        wish = .nothing
        nextLook = nil
        guard hasSomethingToOpen, isActive, !isHeld else { return }

        switch shown {
        case .server:
            if choseOfflineByHand {
                wish = .goToDevice
                return
            }
            guard !mustObserveAgain else { return }
            let missingAt = pathIsThere ? nil : missingSince.map { $0.advanced(by: missingPathFor) }
            let silentAt = outageSince.map { $0.advanced(by: silentServerFor) }
            let due = [missingAt, silentAt].compactMap { $0 }.min()
            if let due, now >= due {
                wish = .goToDevice
            } else if pathIsThere, outageSince != nil {
                wish = .offerDevice
                nextLook = due
            } else {
                nextLook = due
            }
        case .device:
            guard pathIsThere, serverVerified || serverRefused else { return }
            if serverRefused { wish = .goToServer; return }
            if choseOfflineByHand && !returningByHand { wish = .offerServer }
            else { wish = .goToServer }
        }
    }
}
