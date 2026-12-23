# Notifications

The server can send a message to a phone or a computer when something happens,
even with the app closed: a new episode is out, a download has finished, a disk
is full, or somebody keeps trying to sign in.

Messages travel two ways, and an account can use both:

- **In the browser**, on a computer, an Android phone, or an iPhone or iPad with
  the app on the Home Screen. Nothing to install and nothing to set up on the
  server.
- **Through [ntfy](https://ntfy.sh)**, a free notification app for Android,
  iPhone and computers. It works with the public ntfy.sh server or your own.

Only adult accounts receive notifications. They need the server's SQLite
storage, which every current installation uses.

## Turning them on in a browser

1. Open the app on the device that should receive the messages. The address has
   to be **https**, or `localhost`; browsers allow notifications nowhere else.
2. Open **Settings → Notifications** and select **Turn on in this browser**.
3. Allow notifications when the browser asks, then select **Send a test**.

On an iPhone or iPad, first [add the app to the Home
Screen](mobile.md#iphone-and-ipad) and open it from there. It needs iOS or
iPadOS 16.4 or newer. The desktop apps do not offer browser notifications; use
ntfy there.

The browser's push service learns only that something happened. The text is
fetched from your own server. Each device is turned on separately, and signing
out turns it off.

## Setting up ntfy

**The administrator** opens **Settings → Services and notification channels →
Notification channels**:

1. Enter the server address, `https://ntfy.sh` or your own.
2. For a server at home, turn on **This server is on my home network**. It
   allows that one private address and nothing else.
3. Enter an access token only if your ntfy server requires sign-in.
4. Turn **ntfy notifications** on.

**Each account** then opens **Settings → Notifications**:

1. Select **Set up ntfy**. The server makes up a long random address.
2. Install the ntfy app and subscribe to that address.
3. Select **Send a test**.

Anyone who knows the address can read the messages, so do not pass it on. **New
address** replaces it; every device then has to subscribe again.

## What is sent

| Message | At first |
| --- | --- |
| A new episode of a followed series is out | on |
| A followed episode is downloaded | on |
| Any other download finished | off |
| A download failed | on |
| An automatic download needs attention | on |
| The download queue finished | off |

Administrators also have:

| Message | At first |
| --- | --- |
| A sign-in source was banned automatically | on |
| Repeated failed sign-ins from one source | on |
| An administrator signed in from a new address | on |
| The download queue stopped or runs again | on |
| Security changes on administrator accounts | always on |
| Include downloads of other accounts | off |

An account hears only about its own downloads and follows, and only about titles
it may still see. Several events of one kind within two minutes arrive as one
message, so a downloaded season is a single notification.

**Quiet hours** hold messages back until they end. Two kinds do not wait: a
stopped download queue and a security change on an administrator account.

**With titles** or **Without titles** decides what the message says. Choose
**Without titles** on a device other people look at, or when you do not want the
ntfy server to read the names.

## When nothing arrives

- Select **Send a test**. It says at once when the message could not be
  delivered.
- **Notifications are blocked for this site** means the browser refused them.
  Allow them in its settings for the site.
- **ntfy refused the last message**: an administrator has to check the server
  address and token, then create a new address.
- **No notification channel is switched on**: an administrator turned both off
  in **Settings → Services and notification channels**.

## Related

- [Following series and films](downloads.md#following-series-and-films)
- [Sign-in security](users.md#sign-in-security)
- How it is built: [design notes](notifications-spec.md)
