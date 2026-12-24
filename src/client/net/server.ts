declare const __STATIC_HOST__: boolean;
declare const __GAME_SERVER__: string;

/** The game server this build belongs to: the one named when it was built, or else the one that served the page. */
export const HOME_SERVER = __GAME_SERVER__ || `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`;
/** False for a build that only has files behind it. It offers bot matches alone. */
export const ONLINE = !__STATIC_HOST__ || __GAME_SERVER__ !== '';
