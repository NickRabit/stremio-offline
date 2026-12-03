/** An episode's place in the show as the player names it, on the web and on the TV alike
 *  (`EpisodeCode.kt`): `S1 · E2`. */
export const episodeCode = (season: number, episode: number) => `S${season} · E${episode}`;

/** The player's episode line: the code first, then the episode's own name when it has one. */
export const episodeLine = (season: number, episode: number, name?: string) =>
  name ? `${episodeCode(season, episode)} · ${name}` : episodeCode(season, episode);
