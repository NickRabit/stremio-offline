# Online-only sources

An addon may offer a film that is played only while the service is online. The
stream response carries a versioned handle instead of a media address:

```json
{
  "onlineSource": {
    "version": 1,
    "kind": "online-drm",
    "provider": "demo",
    "assetId": "movie-123",
    "sourceId": "widevine-dash"
  }
}
```

`kind` is `online-clear` or `online-drm`. The handle contains no manifest URL,
licence URL, token, cookie or header. A later playback request asks the owning
integration to resolve it again.

The server validates these fields, keeps the handle under the addon that offered
it, and discards any URL, infohash, subtitle address and request headers in the
same stream object. A listing exposes it as online-only and not playable by the
current clients. Inspection and download admission refuse it. It cannot enter a
download queue, a library or a travel package.

The first contract carries no authentication or licence exchange. Those belong
in a provider integration and temporary playback sessions. The integration uses
the user's own account and the service's ordinary licence exchange. Media files
and licence responses must not be persisted in the ordinary download stores or
backups.
