import Foundation
import OfflineCore
import OfflinePhone
import Security

struct SessionKeys: SessionStore {
    #if os(macOS)
    private let service = (Bundle.main.bundleIdentifier ?? "cz.stremiooffline.mac") + ".session"
    #else
    private let service = "cz.stremiooffline.phone.session"
    #endif

    private func query(_ base: String) -> [CFString: Any] {
        [kSecClass: kSecClassGenericPassword, kSecAttrService: service, kSecAttrAccount: base]
    }

    /// The keychain outlives a deleted app; its accounts must not come back with a new one.
    /// What went wrong, in the words of the system, when something is left.
    @discardableResult func forgetAll() -> String? {
        // A Mac deletes one at a time.
        var result = errSecSuccess
        while result == errSecSuccess { result = SecItemDelete([kSecClass: kSecClassGenericPassword, kSecAttrService: service] as CFDictionary) }
        return result == errSecItemNotFound ? nil : SecCopyErrorMessageString(result, nil) as String? ?? "\(result)"
    }

    func forget(_ base: String) { SecItemDelete(query(base) as CFDictionary) }

    func load(_ base: String) -> [String: String] {
        var found: CFTypeRef?
        guard SecItemCopyMatching(query(base).merging([kSecReturnData: true]) { $1 } as CFDictionary, &found) == errSecSuccess,
              let data = found as? Data else { return [:] }
        return (try? JSONDecoder().decode([String: String].self, from: data)) ?? [:]
    }

    func save(_ base: String, _ cookies: [String: String]) {
        guard let data = try? JSONEncoder().encode(cookies) else { return }
        let result = SecItemUpdate(query(base) as CFDictionary, [kSecValueData: data] as CFDictionary)
        if result == errSecItemNotFound {
            SecItemAdd(query(base).merging([kSecValueData: data,
                                            kSecAttrAccessible: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly]) { $1 } as CFDictionary, nil)
        }
    }
}

struct Choices: OfflinePhone.Choices {
    private let defaults = UserDefaults.standard

    subscript(key: String) -> String? {
        get { defaults.string(forKey: key) }
        nonmutating set {
            if let newValue {
                defaults.set(newValue, forKey: key)
            } else {
                defaults.removeObject(forKey: key)
            }
        }
    }
}
