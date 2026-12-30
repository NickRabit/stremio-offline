#!/usr/bin/env python3
"""Makes the project of the trial app out of the shipping one, so the two never drift apart.

    python3 experiments/tvos-mkv/tools/project.py
    xcodebuild -project experiments/tvos-mkv/app/StremioTrial.xcodeproj -scheme StremioTrial ...

It has an identifier of its own and sits beside the real app. The shipping project is only read.
"""
import pathlib, re, shutil

here = pathlib.Path(__file__).resolve().parent.parent
real = here.parent.parent / "apple-tv" / "StremioOffline.xcodeproj"
made = here / "app" / "StremioTrial.xcodeproj"
text = (real / "project.pbxproj").read_text()


def swap(old, new, count=None):
    global text
    found = text.count(old)
    assert found and (count is None or found == count), (old, found)
    text = text.replace(old, new)


swap("path = App;", "path = ../../../apple-tv/App;\n\t\t\tname = App;", 1)
swap("path = Walk;", "path = ../../../apple-tv/Walk;\n\t\t\tname = Walk;", 1)
swap('relativePath = "../apple-core"', 'relativePath = "../../../apple-core"', 1)
swap("INFOPLIST_FILE = Support/Info.plist", "INFOPLIST_FILE = ../../../apple-tv/Support/Info.plist", 2)
swap("cz.stremiooffline.appletv", "cz.stremiooffline.appletv.trial")
swap('INFOPLIST_KEY_CFBundleDisplayName = "Stremio Offline"', 'INFOPLIST_KEY_CFBundleDisplayName = "MKV trial"', 2)
swap("TVOS_DEPLOYMENT_TARGET = 17.0", "TVOS_DEPLOYMENT_TARGET = 17.4", 2)
swap("SWIFT_ACTIVE_COMPILATION_CONDITIONS = DEBUG", 'SWIFT_ACTIVE_COMPILATION_CONDITIONS = "DEBUG MKV_TRIAL"', 1)
swap("SWIFT_COMPILATION_MODE = wholemodule;", "SWIFT_COMPILATION_MODE = wholemodule;\n\t\t\t\tSWIFT_ACTIVE_COMPILATION_CONDITIONS = MKV_TRIAL;", 1)
# The package of the experiment and the one file that ties it to the page.
swap("/* Begin PBXBuildFile section */", "/* Begin PBXBuildFile section */\n\t\tB10000000000000000000002 = {isa = PBXBuildFile; productRef = B10000000000000000000001; };\n\t\tB10000000000000000000004 = {isa = PBXBuildFile; fileRef = B10000000000000000000003; };", 1)
swap("/* Begin PBXFileReference section */", '/* Begin PBXFileReference section */\n\t\tB10000000000000000000003 = {isa = PBXFileReference; lastKnownFileType = sourcecode.swift; name = Trial.swift; path = ../App/Trial.swift; sourceTree = "<group>"; };', 1)
swap("\t\t\t\tA10000000000000000000003 /* Products */,", "\t\t\t\tB10000000000000000000003,\n\t\t\t\tA10000000000000000000003 /* Products */,", 1)
swap("\t\t\t\tA10000000000000000000022 /* OfflineCore in Frameworks */,", "\t\t\t\tA10000000000000000000022 /* OfflineCore in Frameworks */,\n\t\t\t\tB10000000000000000000002,", 1)
swap("\t\t\t\tA10000000000000000000021 /* OfflineCore */,", "\t\t\t\tA10000000000000000000021 /* OfflineCore */,\n\t\t\t\tB10000000000000000000001,", 1)
swap('\t\t\t\tA10000000000000000000020 /* XCLocalSwiftPackageReference "../apple-core" */,', '\t\t\t\tA10000000000000000000020 /* XCLocalSwiftPackageReference "../apple-core" */,\n\t\t\t\tB10000000000000000000005,', 1)
swap("/* Begin XCLocalSwiftPackageReference section */", '/* Begin XCLocalSwiftPackageReference section */\n\t\tB10000000000000000000005 = {isa = XCLocalSwiftPackageReference; relativePath = ..; };', 1)
swap("/* Begin XCSwiftPackageProductDependency section */", "/* Begin XCSwiftPackageProductDependency section */\n\t\tB10000000000000000000001 = {isa = XCSwiftPackageProductDependency; productName = MkvTrial; };", 1)
swap("/* Begin PBXBuildFile section */", "/* Begin PBXBuildFile section */\n\t\tB10000000000000000000007 = {isa = PBXBuildFile; fileRef = B10000000000000000000006; };", 1)
swap("/* Begin PBXFileReference section */", '/* Begin PBXFileReference section */\n\t\tB10000000000000000000006 = {isa = PBXFileReference; lastKnownFileType = sourcecode.swift; name = TrialWalk.swift; path = ../Walk/TrialWalk.swift; sourceTree = "<group>"; };', 1)
swap("\t\t\t\tB10000000000000000000003,\n", "\t\t\t\tB10000000000000000000003,\n\t\t\t\tB10000000000000000000006,\n", 1)
text, found = re.subn(r"(A10000000000000000000033 /\* Sources \*/ = \{.*?files = \(\n)", r"\1\t\t\t\tB10000000000000000000007,\n", text, count=1, flags=re.S)
assert found == 1
text, found = re.subn(r"(A10000000000000000000007 /\* Sources \*/ = \{.*?files = \(\n)", r"\1\t\t\t\tB10000000000000000000004,\n", text, count=1, flags=re.S)
assert found == 1
swap("StremioOffline", "StremioTrial")

shutil.rmtree(made, ignore_errors=True)
(made / "xcshareddata" / "xcschemes").mkdir(parents=True)
(made / "project.pbxproj").write_text(text)
scheme = (real / "xcshareddata" / "xcschemes" / "StremioOffline.xcscheme").read_text()
(made / "xcshareddata" / "xcschemes" / "StremioTrial.xcscheme").write_text(scheme.replace("StremioOffline", "StremioTrial"))
print(made)
