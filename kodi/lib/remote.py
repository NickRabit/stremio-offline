"""Libraries of Jellyfin, Emby and Plex."""

from .browse import GridPage
from .title import TitlePage


class RemoteLibraryPage(GridPage):
    pass


class RemoteTitlePage(TitlePage):
    pass
