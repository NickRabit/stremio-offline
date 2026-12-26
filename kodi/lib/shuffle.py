"""Play random: starts a library or folder run, plays its films and follows them on."""

from . import model, remote_model
from .api import ApiError
from .shell import MENU, explain, say, tv
from .side import option

CARDS, BUTTON = 100, 22


def toolbar(page, available=True):
    """Shows Play random on the second toolbar button when it is free."""
    if available and not page.getProperty("second"):
        page.setProperty("second", tv("library_play_random"))


def click(page, control):
    """Starts the run for the level on screen; True when control 22 was its button."""
    if control != BUTTON or page.getProperty("second") != tv("library_play_random"):
        return False
    target = _here(page)
    if target:
        _start(page, target)
    return True


def menu(page, action):
    """MENU on a library or folder card opens the side panel with the one Play random action."""
    if action.getId() != MENU or page.getFocusId() != CARDS:
        return False
    cards = getattr(page, "cards", None) or []
    at = page.getControl(CARDS).getSelectedPosition()
    if isinstance(at, bool) or not isinstance(at, int) or not 0 <= at < len(cards):
        return False
    target = _card_target(page, cards[at], at)
    if not target:
        return False
    page.open_side(target["title"] or tv("library_play_random"),
                   [option(tv("library_play_random"), lambda: _start(page, target))])
    return True


def played(page, ended=False):
    """A shuffled film a page started is over; runs in a worker."""
    run = getattr(page, "shuffle_run", None)
    result = getattr(page.session, "watch_result", None) or {}
    if run and result.get("kind") == "next":
        page.in_row = page.in_row + 1 if result.get("automatic") else 0
        page.work(_next, page, run, False)
    elif run and result.get("kind") == "decline":
        page.work(_finish, page, run)
    elif run:
        if result.get("kind") == "touched":
            page.in_row = 0
        _after(page, run, ended)


def _after(page, run, ended):
    if ended:
        page.work(_next, page, run)
    else:
        page.work(_finish, page, run)


def _start(page, target):
    if getattr(page, "shuffling", False) or page.session.opening():
        return
    page.shuffling = True
    page.in_row = 0
    page.work(_begin, page, target)


def _begin(turn, page, target):
    try:
        _ask(turn, page, target)
    finally:
        page.shuffling = False


def _ask(turn, page, target):
    old = getattr(page, "shuffle_run", None)
    if old:
        _forget(page, old, delete=True)
    if not page.current(turn):
        return
    try:
        if target["kind"] == "local":
            answer = page.client.start_shuffle(target["path"])
        else:
            answer = page.client.start_remote_shuffle(target["library"], target.get("parent"))
    except ApiError as error:
        if error.status == 401:
            raise
        if page.current(turn):
            say(_start_words(error, target["kind"]))
        return
    if not page.current(turn):
        _drop_answer(page.client, answer)
        return
    run = _run(answer, target["kind"])
    if not run:
        say(tv("library_play_random_empty"))
        return
    page.shuffle_run = run
    page.setProperty("next", run["upcoming"])
    _play(page, turn, run, True)


def _next(turn, page, run, ask=True):
    if not page.current(turn) or getattr(page, "shuffle_run", None) is not run:
        _forget(page, run, delete=True)
        return
    upcoming = run.get("upcoming") or ""
    if not upcoming:
        _forget(page, run, delete=True)
        return
    if ask and not page.next_wanted(turn, upcoming):
        _forget(page, run, delete=True)
        return
    if not page.current(turn) or getattr(page, "shuffle_run", None) is not run:
        _forget(page, run, delete=True)
        return
    try:
        answer = page.client.shuffle_next(run["id"])
    except ApiError as error:
        if error.status == 401:
            raise
        if error.status in (404, 410):
            _forget(page, run, delete=False)
        else:
            if page.current(turn):
                say(explain(error))
            _forget(page, run, delete=True)
        return
    if not page.current(turn) or getattr(page, "shuffle_run", None) is not run:
        _forget(page, run, delete=True)
        return
    item = answer.get("item") if isinstance(answer, dict) else None
    if not isinstance(item, dict) or not _usable(item, run["kind"]):
        _forget(page, run, delete=True)
        return
    run["item"] = item
    run["upcoming"] = _upcoming(answer)
    page.setProperty("next", run["upcoming"])
    _play(page, turn, run, False)


def _play(page, turn, run, starting):
    card, chosen, problem = _target_for(page, turn, run["kind"], run["item"])
    if problem == "stale" or not page.current(turn):
        if getattr(page, "shuffle_run", None) is run:
            page.shuffle_run = None
            page.in_row = 0
            if not getattr(page, "gone", False):
                page.clearProperty("next")
        _delete(page.client, run["id"])
        return
    if getattr(page, "shuffle_run", None) is not run:
        _delete(page.client, run["id"])
        return
    if card is None:
        say(_problem_words(problem, run["kind"], starting))
        _forget(page, run, delete=True)
        return
    card["nextName"] = run.get("upcoming") or ""
    card["inRow"] = page.in_row
    page.session.worker = page.work
    page.session.play(card, chosen, 0, after=lambda ended: played(page, ended) if page.shuffle_run is run else _finish(None, page, run),
                      alive=lambda: page.current(turn) and page.shuffle_run is run)


def _finish(turn, page, run):
    _forget(page, run, delete=True)


def _forget(page, run, delete=True):
    if getattr(page, "shuffle_run", None) is run:
        page.shuffle_run = None
        page.in_row = 0
        if not getattr(page, "gone", False):
            page.clearProperty("next")
    if delete:
        _delete(page.client, run["id"])


def _delete(client, run_id):
    try:
        client.delete_shuffle(run_id)
    except ApiError as error:
        if error.status == 401:
            raise


def _drop_answer(client, answer):
    run_id = answer.get("id") if isinstance(answer, dict) else None
    if isinstance(run_id, str) and run_id:
        _delete(client, run_id)


def _start_words(error, kind):
    if error.status in (404, 410):
        return tv("library_play_random_empty")
    return tv("media_server_error" if kind == "remote" else "tv_load_error")


def _problem_words(problem, kind, starting):
    if problem == "empty":
        return tv("library_play_random_empty")
    if isinstance(problem, ApiError):
        if problem.status in (404, 410):
            return tv("library_play_random_empty")
        if starting:
            return tv("media_server_error" if kind == "remote" else "tv_load_error")
        return explain(problem)
    return tv("media_server_error" if kind == "remote" else "tv_load_error")


def _run(answer, kind):
    if not isinstance(answer, dict):
        return None
    run_id, item = answer.get("id"), answer.get("item")
    if not isinstance(run_id, str) or not run_id or not isinstance(item, dict) or not _usable(item, kind):
        return None
    return {"id": run_id, "kind": kind, "item": item, "upcoming": _upcoming(answer)}


def _usable(item, kind):
    return bool(_path(item)) if kind == "local" else bool(_remote_ref(item))


def _upcoming(answer):
    upcoming = answer.get("upcoming") if isinstance(answer, dict) else None
    title = upcoming.get("title") if isinstance(upcoming, dict) else None
    return title if isinstance(title, str) else ""


def _path(item):
    path = item.get("path") if isinstance(item, dict) else None
    return path if isinstance(path, str) and path else None


def _remote_ref(item):
    remote = item.get("remote") if isinstance(item, dict) else None
    if not isinstance(remote, dict):
        return None
    library, item_id = remote.get("libraryId"), remote.get("itemId")
    if isinstance(library, str) and library and isinstance(item_id, str) and item_id:
        return library, item_id
    return None


def _target_for(page, turn, kind, item):
    if kind == "local":
        path = _path(item)
        if not path:
            return None, None, "empty"
        name = _title(item) or path.rsplit("/", 1)[-1]
        try:
            raw = page.client.library_source(path)
        except ApiError as error:
            if error.status == 401:
                raise
            return None, None, error
        if not page.current(turn):
            return None, None, "stale"
        if not isinstance(raw, dict) or not raw.get("sourceId"):
            return None, None, "empty"
        chosen = model.source(dict(raw, kind="library", playable=True, localPath=path))
        if not chosen:
            return None, None, "empty"
        card = {"name": name, "under": "", "target": ("file", path), "progressKey": "file:" + path,
                "series": None, "shuffle": True}
        return card, chosen, None
    ref = _remote_ref(item)
    if not ref:
        return None, None, "empty"
    library, item_id = ref
    try:
        streams = page.client.remote_sources(library, item_id)
    except ApiError as error:
        if error.status == 401:
            raise
        return None, None, error
    if not page.current(turn):
        return None, None, "stale"
    chosen = _first_stream(streams)
    if not chosen:
        return None, None, "empty"
    card = _remote_card(page, turn, library, item_id, _title(item))
    if card is None:
        return None, None, "stale"
    return card, chosen, None


def _first_stream(streams):
    for raw in streams if isinstance(streams, list) else []:
        if isinstance(raw, dict) and raw.get("playable") and isinstance(raw.get("remoteItem"), dict) and raw.get("sourceId"):
            made = model.source(raw)
            if made:
                return made
    return None


def _remote_card(page, turn, library, item_id, title):
    """The card the film saves under: the catalogue title when the item has an identity, else the item."""
    card = {"name": title or "Video", "under": "", "target": ("remote", library, item_id),
            "progressKey": None, "series": None, "shuffle": False}
    try:
        detail = page.client.remote_item(library, item_id)
    except ApiError as error:
        if error.status == 401:
            raise
        return card
    if not page.current(turn):
        return None
    if not isinstance(detail, dict):
        return card
    if not title and detail.get("name"):
        card["name"] = str(detail["name"])
    if detail.get("type") == "movie":
        identity = remote_model.identity(detail)
        if identity:
            card.update(target=("title", "movie", identity), progressKey="movie:" + identity)
        return card
    if detail.get("type") != "episode":
        return card
    pair, series_id = remote_model.pair(detail), detail.get("seriesId")
    if not pair or not series_id or pair[0] < 0 or pair[1] < 1:
        return card
    try:
        parent = page.client.remote_item(library, series_id)
    except ApiError as error:
        if error.status == 401:
            raise
        return card
    if not page.current(turn):
        return None
    identity = remote_model.identity(parent) if isinstance(parent, dict) and parent.get("type") == "series" else None
    if identity:
        season, episode = pair
        code = "%s:%d:%d" % (identity, season, episode)
        card.update(target=("title", "series", code), progressKey="series:" + code,
                    series={"id": identity, "name": str(parent.get("name") or title), "season": season, "episode": episode})
    return card


def _title(item):
    title = item.get("title") if isinstance(item, dict) else None
    return title.strip() if isinstance(title, str) and title.strip() else ""


def _here(page):
    from .local import LocalPage
    from .remote import RemoteLibraryPage
    if isinstance(page, RemoteLibraryPage):
        library = page.library.get("id") if isinstance(page.library, dict) else None
        if not library:
            return None
        return {"kind": "remote", "library": library, "parent": page.parent, "title": _heading(page)}
    if isinstance(page, LocalPage) and isinstance(page.path, str):
        return {"kind": "local", "path": page.path, "title": _heading(page)}
    return None


def _heading(page):
    found = page._heading() if hasattr(page, "_heading") else getattr(page, "heading", "")
    return str(found or page.getProperty("heading") or tv("tv_library_title"))


def _card_target(page, card, at):
    from .library import LibrariesPage
    from .local import LocalPage
    from .remote import RemoteLibraryPage
    ref = card.get("page") if isinstance(card.get("page"), (tuple, list)) else None
    if isinstance(page, LibrariesPage):
        if ref and ref[0] == "local" and isinstance(ref[1], str):
            return {"kind": "local", "path": ref[1], "title": str(card.get("name") or "")}
        if ref and ref[0] == "remote-library" and isinstance(ref[1], dict) and ref[1].get("id"):
            return {"kind": "remote", "library": ref[1]["id"], "parent": None,
                    "title": str(card.get("name") or ref[1].get("name") or "")}
        return None
    if isinstance(page, RemoteLibraryPage):
        library = page.library.get("id") if isinstance(page.library, dict) else None
        if ref and ref[0] == "remote-library" and card.get("parent") and library:
            return {"kind": "remote", "library": library, "parent": card["parent"], "title": str(card.get("name") or "")}
        return None
    if isinstance(page, LocalPage):
        if card.get("group") is not None:
            return None
        if ref and ref[0] == "local" and isinstance(ref[1], str):
            return {"kind": "local", "path": ref[1], "title": str(card.get("name") or "")}
        folder = card.get("group") is not None or (card.get("open") and card.get("origin") is None and not ref)
        if folder:
            paths = getattr(page, "paths", []) or []
            path = paths[at] if 0 <= at < len(paths) else page.path
            if isinstance(path, str) and path:
                return {"kind": "local", "path": path, "title": str(card.get("name") or "")}
            return None
        if isinstance(page.path, str):
            return {"kind": "local", "path": page.path, "title": _heading(page)}
    return None
