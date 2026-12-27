import XCTest
@testable import OfflinePhone
@testable import OfflineCore

@MainActor final class FormTests: XCTestCase {
    private let server = FakeServer()

    override func setUp() {
        super.setUp()
        Words.use()
        server.on("GET /api/status", ["status": "ok", "version": "1"])
    }

    func testFirstRunChecksInWebOrderAndCountsCodePoints() async {
        var finished = false
        let model = FirstRun(makeClient(server), phoneTexts(), language: "en") { _, _ in finished = true }
        await model.submit()
        XCTAssertEqual(model.error, phoneTexts()("auth_username_too_short"))
        model.username = "ada"
        model.password = "short"
        model.repeatedPassword = "different"
        await model.submit()
        XCTAssertEqual(model.error, phoneTexts()("auth_admin_password_length"))
        model.password = "12345678901😀"
        await model.submit()
        XCTAssertEqual(model.error, phoneTexts()("auth_password_mismatch"))
        XCTAssertFalse(finished)
        XCTAssertTrue(server.lines.isEmpty)
    }

    func testLanguageChangesBeforeSetupAndPasswordsAreClearedOnAcceptance() async {
        server.on("POST /api/auth/setup", ["username": "ada", "role": "admin"], cookies: ["stremio_offline_session=a"])
        server.on("GET /api/auth/me", ["username": "ada", "role": "admin"])
        var current = ""
        var landed: Account?
        let model = FirstRun(makeClient(server), phoneTexts(), language: "en", changed: { current = $0.language }) { _, account in landed = account }
        model.language = "cs-CZ"
        XCTAssertEqual(model.texts.language, "cs")
        XCTAssertEqual(current, "cs")
        (model.username, model.password, model.repeatedPassword) = (" ada ", "a-long-secret", "a-long-secret")
        await model.submit()
        XCTAssertEqual(model.step, .tmdb)
        XCTAssertEqual(model.password, "")
        XCTAssertEqual(model.repeatedPassword, "")
        XCTAssertEqual(server.bodies("POST /api/auth/setup").first?["language"], "cs")
        XCTAssertNil(landed)
        await model.skip()
        XCTAssertEqual(landed?.name, "ada")
        XCTAssertFalse(server.lines.contains("PATCH /api/settings"))
    }

    func testTheTmdbStepCanSaveARefusedKeyAndStillBeSkipped() async {
        server.on("POST /api/auth/setup", ["username": "ada"], cookies: ["stremio_offline_session=a"])
        server.on("GET /api/auth/me", ["username": "ada"])
        server.on("PATCH /api/settings", ["messageKey": "err.tmdbKeyRejected"], status: 400)
        var landed: Account?
        let failed = FirstRun(makeClient(server), phoneTexts(), language: "en") { _, account in landed = account }
        (failed.username, failed.password, failed.repeatedPassword) = ("ada", "a-long-secret", "a-long-secret")
        await failed.submit()
        failed.tmdbKey = " wrong "
        await failed.submit()
        XCTAssertEqual(failed.error, phoneTexts()("err_tmdb_key_rejected"))
        XCTAssertEqual(failed.step, .tmdb)
        XCTAssertNil(landed)
        await failed.skip()
        XCTAssertEqual(landed?.name, "ada")

        server.on("PATCH /api/settings", [:])
        let saved = FirstRun(makeClient(server), phoneTexts(), language: "en") { _, _ in }
        (saved.username, saved.password, saved.repeatedPassword) = ("ada", "a-long-secret", "a-long-secret")
        await saved.submit()
        saved.tmdbKey = " key "
        await saved.submit()
        XCTAssertEqual(server.bodies("PATCH /api/settings").last, ["tmdbApiKey": "key"])
    }

    func testRestrictedFirstRunHasNoTmdbStepAndNoRequestIsSentTwice() async {
        server.on("GET /api/status", ["status": "ok", "version": "1", "restricted": true])
        server.on("POST /api/auth/setup", ["username": "ada"], cookies: ["stremio_offline_session=a"])
        server.on("GET /api/auth/me", ["username": "ada"])
        var landed: Account?
        let restricted = FirstRun(makeClient(server), phoneTexts(), language: "en", restricted: true) { _, account in landed = account }
        (restricted.username, restricted.password, restricted.repeatedPassword) = ("ada", "a-long-secret", "a-long-secret")
        await restricted.submit()
        XCTAssertEqual(landed?.name, "ada")
        XCTAssertFalse(server.lines.contains("PATCH /api/settings"))

        server.forgetLog()
        server.hold("POST /api/auth/setup")
        let held = FirstRun(makeClient(server), phoneTexts(), language: "en", restricted: true) { _, _ in }
        (held.username, held.password, held.repeatedPassword) = ("ada", "a-long-secret", "a-long-secret")
        async let first: Void = held.submit()
        await until("sent") { self.server.lines.contains("POST /api/auth/setup") }
        await held.submit()
        server.release("POST /api/auth/setup")
        await first
        XCTAssertEqual(server.bodies("POST /api/auth/setup").count, 1)
    }

    func testPasswordChangeChecksAndSendsTheFactorOnlyWhenTheAccountHasOne() async {
        server.on("PATCH /api/auth/password", ["username": "ada", "role": "admin", "mustChangePassword": false])
        let account = Account(["username": "ada", "role": "admin", "mustChangePassword": true, "twoFactor": true])
        var landed: Account?
        let model = PasswordChange(makeClient(server), account: account, texts: phoneTexts()) { _, next in landed = next }
        XCTAssertEqual(model.name, "ada")
        model.currentPassword = "old"
        model.newPassword = "12345"
        model.repeatedPassword = "different"
        await model.submit()
        XCTAssertEqual(model.error, phoneTexts()("auth_new_password_too_short"))
        model.newPassword = "a-new-password"
        model.repeatedPassword = "not-it"
        await model.submit()
        XCTAssertEqual(model.error, phoneTexts()("auth_password_mismatch"))
        model.repeatedPassword = "a-new-password"
        model.code = "654-321"
        await model.submit()
        XCTAssertEqual(server.bodies("PATCH /api/auth/password").first?["code"], "654321")
        XCTAssertEqual(model.currentPassword, "")
        XCTAssertEqual(model.newPassword, "")
        XCTAssertEqual(model.repeatedPassword, "")
        XCTAssertEqual(landed?.unfinished, nil)

        let plain = PasswordChange(makeClient(server), account: Account(["username": "ada", "mustChangePassword": true]), texts: phoneTexts()) { _, _ in }
        plain.currentPassword = "old"
        plain.newPassword = "a-new-password"
        plain.repeatedPassword = "a-new-password"
        await plain.submit()
        XCTAssertEqual(server.bodies("PATCH /api/auth/password").last?["code"], .null)
    }

    func testPasswordChangeCannotBeSentTwiceWhileItsAnswerIsOut() async {
        server.on("PATCH /api/auth/password", ["username": "ada", "mustChangePassword": false])
        let model = PasswordChange(makeClient(server), account: Account(["username": "ada", "mustChangePassword": true]), texts: phoneTexts()) { _, _ in }
        (model.currentPassword, model.newPassword, model.repeatedPassword) = ("old", "a-new-password", "a-new-password")
        server.hold("PATCH /api/auth/password")
        async let first: Void = model.submit()
        await until("sent") { self.server.lines.contains("PATCH /api/auth/password") }
        await model.submit()
        server.release("PATCH /api/auth/password")
        await first
        XCTAssertEqual(server.bodies("PATCH /api/auth/password").count, 1)
    }

    func testSecondFactorStepsGroupTheKeyAndRequireSavedCodes() async {
        let secret = "ABCDEFGHIJKLMNOP"
        let codes = (0..<10).map { "CODE-\(String(format: "%04d", $0))" }
        server.on("POST /api/auth/two-factor/setup", ["secret": .string(secret), "otpauthUri": "otpauth://totp/x"])
        server.on("POST /api/auth/two-factor/enable", ["recoveryCodes": .array(codes.map(JSON.string))])
        server.on("GET /api/auth/me", ["username": "ada", "twoFactor": true, "twoFactorSetupRequired": false])
        let account = Account(["username": "ada", "twoFactorSetupRequired": true])
        var landed: Account?
        let model = SecondFactorSetup(makeClient(server), account: account, texts: phoneTexts()) { _, next in landed = next }
        XCTAssertEqual(model.name, "App 1")
        model.password = "secret"
        await model.submit()
        XCTAssertEqual(model.step, .scan)
        XCTAssertEqual(model.password, "")
        XCTAssertEqual(model.groupedKey, "ABCD EFGH IJKL MNOP")
        model.code = "123-456"
        await model.submit()
        XCTAssertEqual(model.step, .recovery)
        XCTAssertEqual(model.codes, codes)
        XCTAssertEqual(model.codesFile, "Stremio Offline recovery codes for ada\n\n\(codes.joined(separator: "\n"))\n")
        await model.submit()
        XCTAssertNil(landed)
        model.saved = true
        await model.submit()
        XCTAssertEqual(landed?.unfinished, nil)
        XCTAssertEqual(landed?.raw["twoFactorSetupRequired"].isTrue, false)
    }

    func testSecondFactorBadAndExpiredCodes() async {
        server.on("POST /api/auth/two-factor/setup", ["secret": "ABCD", "otpauthUri": "otpauth://totp/x"])
        server.on("POST /api/auth/two-factor/enable", ["messageKey": "err.badCode"], status: 400)
        let model = SecondFactorSetup(makeClient(server), account: Account(["username": "ada"]), texts: phoneTexts()) { _, _ in }
        model.password = "secret"
        await model.submit()
        model.code = "000000"
        await model.submit()
        XCTAssertEqual(model.step, .scan)
        XCTAssertEqual(model.code, "")
        XCTAssertEqual(model.error, phoneTexts()("err_bad_code"))
        XCTAssertEqual(model.secret, "ABCD")

        server.on("POST /api/auth/two-factor/enable", ["messageKey": "err.twoFactorSetupExpired"], status: 410)
        model.code = "123456"
        await model.submit()
        XCTAssertEqual(model.step, .password)
        XCTAssertEqual(model.secret, "")
        XCTAssertEqual(model.error, phoneTexts()("err_two_factor_setup_expired"))
    }

    func testSecondFactorCannotEnableTwice() async {
        server.on("POST /api/auth/two-factor/setup", ["secret": "ABCD", "otpauthUri": "otpauth://totp/x"])
        server.on("POST /api/auth/two-factor/enable", ["recoveryCodes": ["ONE"]])
        let model = SecondFactorSetup(makeClient(server), account: Account(["username": "ada"]), texts: phoneTexts()) { _, _ in }
        model.password = "secret"
        await model.submit()
        model.code = "123456"
        server.hold("POST /api/auth/two-factor/enable")
        async let first: Void = model.submit()
        await until("sent") { self.server.lines.contains("POST /api/auth/two-factor/enable") }
        await model.submit()
        server.release("POST /api/auth/two-factor/enable")
        await first
        XCTAssertEqual(server.bodies("POST /api/auth/two-factor/enable").count, 1)
    }

    func testProfileRemovalEligibilityIsPublishedOnlyAfterTheAnswerAllowsIt() async {
        server.on("GET /api/profiles", [
            "profiles": [["id": "a", "username": "Ada", "current": true],
                         ["id": "b", "username": "Ben", "unlock": "pin"]],
            "canAdd": true, "canSignOut": true, "canRemove": true,
        ])
        let model = ProfilesModel(makeClient(server), phoneTexts()) {}
        XCTAssertFalse(model.canRemove)
        XCTAssertFalse(model.canSignOut)
        XCTAssertTrue(model.canSignOutInMenu)
        await model.load()
        XCTAssertTrue(model.canRemove)
        XCTAssertEqual(model.others.map(\.name), ["Ben"])
        model.choose(model.others[0])
        XCTAssertFalse(model.canConfirm)
        model.press(1)
        XCTAssertTrue(model.canConfirm)
        model.usePassword()
        XCTAssertFalse(model.canConfirm)
        model.password = "secret"
        XCTAssertTrue(model.canConfirm)

        let child = ProfilesModel(makeClient(server), phoneTexts(), child: true) {}
        XCTAssertFalse(child.canSignOutInMenu)
        await child.load()
        XCTAssertFalse(child.canRemove)
    }

    func testSignInReadinessFollowsTheCheckedServer() async {
        let model = SignInModel(server: "http://tv.test:8090", phoneTexts(),
                                make: { [self] address in Client(address, transport: server) }) { _, _ in }
        XCTAssertFalse(model.isReady)
        await model.look()
        XCTAssertTrue(model.isReady)
    }
}
