import Foundation
import OfflineCore

public extension Texts {
    func describe(_ error: Error) -> String {
        guard let error = error as? ApiError else { return error.localizedDescription }
        if error.key == ApiError.unreachable.key { return self("tv_err_unreachable") }
        if ["not-the-app", "foreign", "redirect"].contains(error.key) { return self("tv_err_incompatible") }

        if error.key.hasPrefix("err.") {
            let key = resource(error.key)
            if has(key) {
                var text = self(key)
                for (at, name) in (Placeholders.names[key] ?? []).enumerated() {
                    let value = value(error.vars[name]) ?? "{\(name)}"
                    text = text.replacingOccurrences(of: "%\(at + 1)$s", with: value)
                }
                return text
            }
        }
        if !error.message.isEmpty { return error.message }
        switch error.status {
        case 401: return self("tv_err_bad_credentials")
        case 404, 405: return self("tv_err_incompatible")
        case 408: return self("api_timeout")
        case 429: return self("tv_err_too_many", error.retryAfter ?? error.vars["seconds"].int ?? 60)
        default: return self("tv_err_generic")
        }
    }

    private func resource(_ key: String) -> String {
        key.reduce(into: "") { text, character in
            if character == "." {
                text.append("_")
            } else if character.isUppercase {
                text.append("_")
                text.append(contentsOf: character.lowercased())
            } else {
                text.append(character)
            }
        }
    }

    private func value(_ value: JSON) -> String? {
        switch value {
        case .string(let text): return text
        case .number(let number): return number == number.rounded() ? String(Int(number)) : String(number)
        case .bool(let flag): return flag ? "true" : "false"
        case .null: return nil
        case .array, .object: return nil
        }
    }
}
