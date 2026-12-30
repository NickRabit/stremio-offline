"""Connects, signs in and opens Home."""

import hashlib
import json
import os
import shutil

import xbmc
import xbmcgui

from .api import ApiError, Client, normalize_address, same_server
from .art import Artwork
from .device import DevicePreferences
from .home import Home
from .pairing import Pairing
from .sections import CATALOGUE, HOME, LIBRARIES, page_of
from .session import Session
from .shell import ADDON, ART, FOLDER, PROFILE, explain, monitor, say, text, tv
from .subtitles import FOLDER as SUBTITLES

CHOOSER = "chooser"


def cookie_file(address):
    """Each server has its own; the first one keeps the name older versions used for the only one."""
    first = os.path.join(PROFILE, "session.json")
    own = os.path.join(PROFILE, "session-%s.json" % hashlib.sha256(address.encode()).hexdigest()[:16])
    if os.path.exists(own):
        return own
    try:
        with open(first, encoding="utf-8") as file:
            return first if json.load(file).get("base") == address else own
    except (OSError, ValueError, AttributeError):
        return first


def signed_in_at(address=None):
    """The server somebody was signed in to last; an address given is stored as that one."""
    path = os.path.join(PROFILE, "last-server")
    try:
        with open(path, encoding="utf-8") as file:
            last = file.read()
    except OSError:
        last = ""
    if address and address != last:
        with open(path, "w", encoding="utf-8") as file:
            file.write(address)
    return address or last


def client_of(address):
    return Client(address, cookie_file(address),
                  "Kodi (%s)" % (xbmc.getInfoLabel("System.FriendlyName") or "TV"),
                  preferences=DevicePreferences(os.path.join(PROFILE, "device.json")))


def other_server(client):
    """A client of another server that answers, or None when the person stays."""
    typed = client.base
    while not monitor.abortRequested():
        typed = xbmcgui.Dialog().input(tv("tv_change_server"), typed)
        if not typed:
            return None
        address = normalize_address(typed)
        if not address:
            say(text(32005))
            continue
        if same_server(address, client.base):
            say(tv("tv_same_server"))
            continue
        other = client_of(address)
        try:
            other.status()
        except ApiError as error:
            secure = other.secure_base() if error.key == "https" else None
            if secure:
                typed = secure
            else:
                say(explain(error))
            continue
        # Whoever was signed in there last may have a PIN, so the server asks who it is now.
        other.forget_session()
        return other
    return None


def connect():
    """A client that reaches the server, or None when the person gave up."""
    address = normalize_address(ADDON.getSetting("server"))
    while not monitor.abortRequested():
        if not address:
            typed = xbmcgui.Dialog().input(text(32001), ADDON.getSetting("server"))
            if not typed:
                return None
            address = normalize_address(typed)
            if not address:
                say(text(32005))
                continue
        client = client_of(address)
        try:
            client.status()
            last = signed_in_at()
            if last and not same_server(last, address):
                # Typed in Kodi's own settings: the account kept there may have a PIN.
                client.forget_session()
            ADDON.setSetting("server", address)
            return client
        except ApiError as error:
            secure = client.secure_base() if error.key == "https" else None
            if secure:
                address = secure
                continue
            again = xbmcgui.Dialog().yesnocustom("Stremio Offline", explain(error), text(32020), text(32004), text(32003))
            if again in (-1, 2):
                return None
            if again == 0:
                ADDON.setSetting("server", address)
                address = None
    return None


def sign_in(client):
    """True once an account is signed in, or CHOOSER when the device remembers people."""
    try:
        account = client.me() or {}
        if account.get("setup"):
            say(text(32006))
            return False
        if account.get("deviceCredential") is False:
            try:
                client.device_credential()
            except ApiError as error:
                if error.status == 401:
                    return _device_chooser(client)
        client.account = account
        return True
    except ApiError as error:
        if error.status != 401:
            say(explain(error))
            return False
    return _device_chooser(client)


def _device_chooser(client):
    client.account = None
    client.forget_session()
    try:
        answer = client.profiles()
    except ApiError as error:
        if error.status not in (401, 404):
            say(explain(error))
            return False
    else:
        if any(isinstance(one, dict) for one in (answer or {}).get("profiles", [])):
            return CHOOSER
    client.forget()
    window = Pairing("stremio-pair.xml", FOLDER, "Default", "1080i", client=client)
    window.doModal()
    if window.error:
        say(str(window.error) if window.error.key == "storage" else explain(window.error))
    return window.done


def start_page(client, force_home=False):
    if force_home:
        return HOME
    try:
        wanted = (client.settings() or {}).get("startView")
    except ApiError:
        wanted = None
    account = getattr(client, "account", None)
    account = account if isinstance(account, dict) else {}
    if wanted == "catalog" and account.get("child") and account.get("catalogue") is not True:
        wanted = None
    return {"catalog": CATALOGUE, "library": LIBRARIES}.get(wanted, HOME)


def clear_local_data():
    for folder in (ART, SUBTITLES):
        shutil.rmtree(folder, ignore_errors=True)


def sign_out(client):
    """Leaves this account; the others remembered on the device stay, as on the TV."""
    try:
        try:
            left = (client.sign_out() or {}).get("remaining", 0)
        except ApiError:
            left = None
        if left == 0:
            client.forget()
        else:
            client.forget_session()
    finally:
        clear_local_data()


def main():
    os.makedirs(PROFILE, exist_ok=True)
    client = connect()
    profile_restart = False
    before = None
    while client and not monitor.abortRequested():
        access = sign_in(client)
        if not access:
            if before:
                client, before = before, None
                continue
            return
        if access is True and before:
            before = None
            ADDON.setSetting("server", client.base)
            clear_local_data()
        if access is True:
            signed_in_at(client.base)
            try:
                client.network()
            except ApiError:
                pass
        session = Session(client, Artwork(client))
        if access == CHOOSER:
            from .profiles import ProfileChooser
            session.show(ProfileChooser, ProfileChooser.SKIN)
        else:
            own = start_page(client, profile_restart)
            profile_restart = False
            while own and not session.closing:
                page = Home if own == HOME else page_of(own)
                own = session.show(page, page.SKIN)
        session.closing = True
        if session.film:
            player = xbmc.Player()
            if player.isPlayingVideo():
                player.stop()
        # The last position is still on its way to the server.
        if session.busy.acquire(timeout=15):
            session.busy.release()
        try:
            session.art.close()
        except Exception:
            pass
        if session.result == "back" and before:
            client, before = before, None
            continue
        if session.result in ("close", "back"):
            return
        if session.result == "profile":
            profile_restart = True
            continue
        if session.result == "server":
            other = other_server(client)
            if other:
                client, before = other, client
            continue
        if session.result == "signout":
            sign_out(client)
            continue
