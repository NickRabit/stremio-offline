import Foundation
import OfflineCore

/// What the leaving page asked the next one to keep. The fields are for the page to read.
public struct PageStand: Equatable, Sendable {
    public let json: JSON

    public init?(_ answer: JSON) {
        guard case .object(let fields) = answer,
              case .object(let stand) = fields["stand"] ?? .null else { return nil }
        json = .object(stand)
        guard json.data.count < 4_096 else { return nil }
    }
}
