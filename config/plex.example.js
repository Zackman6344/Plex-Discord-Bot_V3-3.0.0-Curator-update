// Copy this file to config/plex.js and fill in your Plex server details.
// config/plex.js is gitignored so your Plex token never ends up in version control.
//
// HOW TOKENS WORK HERE
// --------------------
// The bot supports two tokens:
//
//   1. `token`: the identity the bot acts as for everyday queries (library reads,
//      audio playback, queue ownership). RECOMMENDED: create a PIN-less Plex Home
//      managed user dedicated to the bot, sign in as them once, and grab their token.
//      That keeps the bot's activity tracked under a dedicated account and avoids
//      contaminating your owner watch history.
//
//   2. `homeOwnerToken`: your Plex Home OWNER token. Used by !playlist
//      plex-copy / plex-list / plex-play when reaching into another managed user's
//      account (the bot calls /api/home/users/<id>/switch with this token and
//      a PIN supplied via DM). Plex Media also reads Plex history with it, and
//      writes the Plex playlists a slot turns on with /apmedia switch playlists on.
//      Leave empty if you need none of these: the bot still works as the default
//      user without it.
//
//      The switch returns that user's ACCOUNT token, which plex.tv accepts and your
//      server does not: every library call comes back 401. Your server only accepts
//      the per-server access token Plex mints for anyone who is not the owner, so the
//      bot exchanges one for the other via /api/v2/resources. Nothing to configure:
//      it matters only if you are reading helpers/plexHome.js and wondering why the
//      switch is two steps.
//
//      The managed user also has to have the libraries shared with them, which is set
//      in Plex, not here. Without that the exchange has nothing to hand back and the
//      bot says so.
//
// Both tokens come from the same place:
// https://support.plex.tv/hc/en-us/articles/204059436-Finding-an-authentication-token-X-Plex-Token
module.exports = {
  'hostname'       : 'PLEX_LOCAL_IP_OR_HOSTNAME',   // e.g. '192.168.1.10' or 'plex.local'
  'port'           : '32400',
  'https'          : false,
  'token'          : 'BOT_USER_PLEX_TOKEN',          // the user the bot acts as (see comment above)
  'homeOwnerToken' : '',                             // optional: !playlist plex-*, and Plex Media's history reads and playlists
  'managedUser'    : '',                             // optional metadata: the username corresponding to `token`
  'options'        : {
    'identifier': 'plex-discord-bot',
    'product'   : 'Plex Discord Bot',
    'version'   : '3.0.2',
    'deviceName': 'Discord Bot',
    'platform'  : 'Discord',
    'device'    : 'Discord'
  }
};
