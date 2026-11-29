type WebkitVideo = HTMLVideoElement & {
  webkitPresentationMode?: string;
  webkitSupportsPresentationMode?: (mode: string) => boolean;
  webkitSetPresentationMode?: (mode: string) => void;
};

/** Overlay fullscreen keeps the HTML cue layer. Native cues are only for the
 *  video element's own fullscreen (iOS), where those siblings are not shown. */
export const nativeVideoFullscreen = (video: HTMLVideoElement, overlay: HTMLElement | null) => {
  if (document.fullscreenElement === overlay) return false;
  const webkitVideo = video as HTMLVideoElement & { webkitDisplayingFullscreen?: boolean };
  return document.fullscreenElement === video || Boolean(webkitVideo.webkitDisplayingFullscreen);
};

export function inPictureInPicture(video: HTMLVideoElement): boolean {
  if (document.pictureInPictureElement === video) return true;
  return (video as WebkitVideo).webkitPresentationMode === "picture-in-picture";
}

export function nativeVideoPresentation(video: HTMLVideoElement, overlay: HTMLElement | null): boolean {
  return nativeVideoFullscreen(video, overlay) || inPictureInPicture(video);
}

/** Whether the button can work. Where Safari offers its own presentation mode its answer is
 *  the one that counts: an iPhone web app added to the home screen claims the standard API is
 *  enabled, then refuses every request with NotSupportedError, while presentation mode says no
 *  up front. */
export function pictureInPictureSupported(video: HTMLVideoElement): boolean {
  return pictureInPictureRoute(video) !== "none";
}

export function exitPictureInPicture(video: HTMLVideoElement): Promise<void> {
  if (document.pictureInPictureElement === video) return document.exitPictureInPicture();
  const webkit = video as WebkitVideo;
  if (webkit.webkitPresentationMode === "picture-in-picture") webkit.webkitSetPresentationMode?.("inline");
  return Promise.resolve();
}

/** Which way the toggle asks for picture in picture. Safari's own presentation mode decides
 *  wherever Safari offers it, also when it says no: the standard call it exposes beside it is
 *  not to be trusted there (see pictureInPictureSupported). */
export function pictureInPictureRoute(video: HTMLVideoElement): "webkit" | "standard" | "none" {
  const webkit = video as WebkitVideo;
  if (typeof webkit.webkitSupportsPresentationMode === "function") {
    return webkit.webkitSupportsPresentationMode("picture-in-picture") && typeof webkit.webkitSetPresentationMode === "function" ? "webkit" : "none";
  }
  if (document.pictureInPictureEnabled && !video.disablePictureInPicture && typeof video.requestPictureInPicture === "function") return "standard";
  return "none";
}

/** What the browser says about picture in picture, for the log when it fails. */
export function pictureInPictureFacts(video: HTMLVideoElement): Record<string, unknown> {
  const webkit = video as WebkitVideo;
  return {
    route: pictureInPictureRoute(video),
    standardEnabled: document.pictureInPictureEnabled ?? null,
    standardCall: typeof video.requestPictureInPicture === "function",
    disabled: video.disablePictureInPicture,
    webkitMode: webkit.webkitPresentationMode ?? null,
    webkitSupported: typeof webkit.webkitSupportsPresentationMode === "function" ? webkit.webkitSupportsPresentationMode("picture-in-picture") : null,
    readyState: video.readyState,
    mediaSource: video.currentSrc.startsWith("blob:"),
  };
}

/** Enters when not in PiP, leaves when in it. Must not await before calling the API: the
 *  request needs the click's user activation. */
export function togglePictureInPicture(video: HTMLVideoElement): Promise<void> {
  if (inPictureInPicture(video)) return exitPictureInPicture(video);
  const route = pictureInPictureRoute(video);
  if (route === "webkit") {
    (video as WebkitVideo).webkitSetPresentationMode!("picture-in-picture");
    return Promise.resolve();
  }
  if (route === "standard") return video.requestPictureInPicture().then(() => undefined);
  return Promise.reject(new Error("Picture in picture is not available"));
}
