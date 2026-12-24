/** Stands in for the renderer's own lookup in Google Fonts, so no build of it can ask there. */
export const queryRemoteFonts = async (): Promise<never[]> => [];
