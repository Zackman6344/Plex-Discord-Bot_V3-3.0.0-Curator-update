'use strict';
// Bot module ------------------------------------------------------------------
const EventEmitter = require('events');
const fs = require('fs');
const ytdl = require('@distube/ytdl-core');
const config = require('../config/config');
const logger = require('../helpers/logger.js');
const commandLog = require('../helpers/commandLog.js');
const { getPlex } = require('../helpers/plexClient.js');
const playbackButtons = require('../helpers/playbackButtons.js');
const plexResolve = require('../helpers/plexResolve.js');
const seek = require('../helpers/seek.js');
const longForm = require('../helpers/longForm.js');
const voiceHealth = require('../helpers/voiceHealth.js');
const apMediaAutoskip = require('../helpers/apMediaAutoskip.js');
const { FFmpeg } = require('prism-media');
const { Readable, pipeline } = require('stream');
const {
	NoSubscriberBehavior,
	StreamType,
	createAudioPlayer,
	createAudioResource,
	entersState,
	AudioPlayerStatus,
	VoiceConnectionStatus,
	VoiceConnectionDisconnectReason,
	joinVoiceChannel,
	getVoiceConnection
} = require('@discordjs/voice');
const language = require('../'+config.language);
// plex constants ------------------------------------------------------------
const plexConfig = require('../config/plex');
const PLEX_PLAY_START = (plexConfig.https ? 'https://' : 'http://') + plexConfig.hostname + ':' + plexConfig.port;
const PLEX_PLAY_END = '?X-Plex-Token=' + plexConfig.token;

const maxTransmissionGap = 5000;

function getRandomNumber(max) {
	return Math.floor(Math.random() * Math.floor(max));
}

class Bot extends EventEmitter{
		constructor(client){
				super();
				this.client = client;

				// plex config ---------------------------------------------------------------
				this.language = language;
				this.config = config;

				// plex client — shared instance from helpers/plexClient.js so the Bot and command
				// files all hit the same connection pool.
				this.plex = getPlex();
				// plex variables ------------------------------------------------------------
				this.tracks = null;
				this.plexQuery = null;
				this.plexOffset = 0; // default offset of 0
				this.plexPageSize = 10; // default result size of 10
				this.isPlaying = false;
				this.isPaused = false;
				this.songQueue = []; // will be used for queueing songs
				this.volume = 0.2
				this.botPlaylist = null;

				// plex vars for playing audio -----------------------------------------------
				this.dispatcher = null;
				this.voiceChannel = null;
				this.conn = null;
				this.cache_library = {};
				
				this.workingTask = 0;
				this.waitForStart = false;
				this.waitForStartMessage = null;
				this.playRun = 0;
				this.stopGeneration = 0;
				this.stoppedEntry = null;
				// Set by every stop, so the latest one decides what the stopped track's Idle reports:
				// 'skip' or 'stop' from a person's !skip or !stop, else null, and whether the player
				// was paused then.
				this.stopCause = null;
				this.stopPaused = false;
				// {connection, listener}: the playing run's stateChange listener, which notes whether
				// the player was paused when Discord closed the voice connection.
				this.closeWatch = null;
				// The stopGeneration the queue has been resolved against.
				this.stopsHandled = 0;
				// Entries a skip or stop is still owed to, queued behind another head (takeOwedStop).
				this.owedStops = new Set();
				// Set by app/music.js to the book director. Null keeps the runPlayback gate a no-op,
				// which is what every test Bot without books relies on.
				this.books = null;
				// Set by helpers/apMediaGame.js while the Plex Media game runs: (entry, listener ids, stretch)
				// gives why a song is locked for everyone listening, or null to play it; stretch is one object
				// shared by the checks of one stretch of skips. Null plays every song.
				this.autoskip = null;
				this.loadingRuns = 0;
		}
	/**
	 * Work like a simple semaphore to avoid conflict while playing song.
	 */
	beginWorking() {
		this.workingTask++;
	}

	/**
	 *
	 */
	endWorking() {
		this.workingTask--;
		if(this.workingTask == 0 && this.waitForStart) {
			this.waitForStart = false;
			this.playSong(this.waitForStartMessage);
		}
	}

	async findRandomTracksOnPlex(message) {
		if(Object.keys(this.cache_library).length == 0){
			await this.loadLibrary();
		}
		const nombre = getRandomNumber(Object.keys(this.cache_library).length);
		const res = await this.plex.query('/library/sections/' + this.cache_library[Object.keys(this.cache_library)[nombre]].key + '/all?type=10');
		const pool = longForm.partition(res.MediaContainer.Metadata).music;
		if (pool.length === 0) {
			message.reply('That library has no music to pick from.');
			return;
		}
		const nombre2 = getRandomNumber(pool.length);
		const music = this.trackToMusic(pool[nombre2]);
		this.songQueue.push(music);
		if(!this.isPlaying){
			this.playSong(message);
		} else {
			message.reply(language.BOT_ADDTOQUEUE_SUCCES.format({artist : music.artist, title : music.title}));
		}
	}

	/**
	 * Find song when provided with query string, offset, pagesize, and message
	 */
	async findTracksOnPlex(query, offset, pageSize, type = 10) {
		const queryHTTP = encodeURI(query);
		return await this.plex.query('/search/?type=' + type + '&query=' + queryHTTP + '&X-Plex-Container-Start=' + offset + '&X-Plex-Container-Size=' + pageSize);
	}

	/**
	 *
	 */
	async loadMood(id) {
		const res = await this.plex.query('/library/sections/' + id + '/mood?type=10');
		const moods = {};
		if(res.MediaContainer.Directory) {
			for(let mood of res.MediaContainer.Directory) {
				moods[mood.title] = {name: mood.title, key : mood.key, url : '/library/sections/' + id + '/all?type=10&mood=' + mood.key};
			}
		}
		return (Object.keys(moods).length === 0 && moods.constructor == Object ? undefined : moods);
	}

	/**
	 *
	 */
	async loadLibrary(id=-1) {
		try {
			if(id == -1) {
			this.cache_library = {};
			const res = await this.plex.query('/library/sections');
			for(let library of res.MediaContainer.Directory){
				if(library.type == 'artist'){
					this.cache_library[library.key] = {name: library.title, key : library.key, mood : await this.loadMood(library.key)};
					this.emit('libraryAdded', this.cache_library[library.key]);
				}
			}
			
		} else {
			const res = await this.plex.query('/library/sections/' + id);
			if(!res.MediaContainer.title1) {
				this.emit('loadLibraryError', {key: id, err: new Error('Key doesn\'t exist.')});
				return;
			}
			this.cache_library[id] = {name: res.MediaContainer.title1, key: id, mood: await this.loadMood(id)};
			this.emit('libraryAdded', this.cache_library[id]);
		}
		} catch(err) {
			this.emit('loadLibraryError', {key: id, err: err});
		}
	}

	async removeLibrary(id=-1) {
		if(id == -1) {
			;
		} else {
			const library = this.cache_library[id];
			delete this.cache_library[id];
			this.emit('libraryRemoved', library);
		}
	}

	/**
	 *
	 */
	async findArtist(name, message) {
		// Artist : type = 8
		const resArtist = await this.findTracksOnPlex(name, 0, 10, 8);
		const artists = resArtist.MediaContainer.Metadata || [];
		const artist = artists.find(a => !longForm.isLongFormArtist(a));
		if (!artist) {
			if (artists.length) {
				message.reply(longForm.onlyBooksLine(artists));
				return;
			}
			throw new Error('The artist was not found.');
		}
		const resAlbums = await this.plex.query(artist.key);
		const skipped = artists.slice(0, artists.indexOf(artist));
		for(let album of resAlbums.MediaContainer.Metadata) {
			if (longForm.isLongFormAlbum(album)) {
				skipped.push(album);
				continue;
			}
			const resTracks = await this.plex.query(album.key);
			const { music: tracks, books } = longForm.partition(resTracks.MediaContainer.Metadata);
			skipped.push(...books);
			for(let track of tracks) {
				const music = this.trackToMusic(track);
				this.songQueue.push(music);
			}
		}
		const bookLine = skipped.length ? longForm.redirectLine(longForm.worksFor(skipped)) : '';
		message.reply('add ' + name + '\'s albums to the queue.' + (bookLine ? '\n' + bookLine : ''));
		if(!this.isPlaying) {
			this.playSong(message);
		}
	}

	/**
	 *
	 */
	async playOneMood(moodName, message){
		if(Object.keys(this.cache_library).length == 0){
			await this.loadLibrary();
		}
		const musics = [];
		for (let library of Object.values(this.cache_library)){
			if(library.mood[moodName]) {
				const res = await this.plex.query(library.mood[moodName].url)
				for(let track of longForm.partition(res.MediaContainer.Metadata).music){
					musics.push(this.trackToMusic(track));
				}
			}
		}
		if(musics.length > 0) {
			const musicChosen = musics[Math.floor(Math.random() * Math.floor(musics.length))];
			this.songQueue.push(musicChosen);
			if(!this.isPlaying){
				this.playSong(message);
			} else {
				message.reply(language.BOT_ADDTOQUEUE_SUCCES.format({artist : musicChosen.artist, title : musicChosen.title}));
			}
		} else {
			message.reply('I cannot find the mood you\'re looking for :cry:.');
			throw 'mood missing'
		}
	}

	
	/**
	 *
	 */
	trackToMusic(track) {
		const key = track.Media[0].Part[0].key;
		let artist = '';
		const title = track.title;
		if ('originalTitle' in track) {
			artist = track.originalTitle;
		}
		else {
			artist = track.grandparentTitle;
		}
		const album = track.parentTitle;
		// For helpers/apMediaVoice.js, which matches a track heard in voice to a Plex Media list
		// title and needs its length. PMS sends ratingKey as a string.
		const ratingKey = Number(track.ratingKey);
		const duration = Number(track.duration);
		return {'artist' : artist, 'title': title, 'key': key, 'album': album,
			'ratingKey': Number.isSafeInteger(ratingKey) && ratingKey > 0 ? ratingKey : null,
			'duration': Number.isFinite(duration) && duration > 0 ? duration : null};
	};

	/**
	 *
	 */
	async findOneSongOnPlex(query) {
		const res = await this.findTracksOnPlex(query, 0, 1, 10);
		
		const liste = res.MediaContainer.Metadata;
		const taille = res.MediaContainer.size;
		if (taille < 1) {
				throw new Error('The song was not found.');
		}
		return this.trackToMusic(liste[0]);
	};

	async listPlaylist(message) {
		const res = await this.plex.query('/playlists?playlistType=audio' + '&X-Plex-Container-Start=' + 0 + '&X-Plex-Container-Size=' + 100);
		if(res.MediaContainer.Metadata === undefined || res.MediaContainer.Metadata.length === 0) {
			throw new Error("Playlist not find");
		}

		return res.MediaContainer.Metadata;
	}

	async findPlaylist(query, message, random) {
		const queryHTTP = encodeURI(query);
		const res = await this.plex.query('/playlists?playlistType=audio' + '&title=' + queryHTTP + '&X-Plex-Container-Start=' + 0 + '&X-Plex-Container-Size=' + 100);

		if(res.MediaContainer.Metadata === undefined || res.MediaContainer.Metadata.length === 0) {
			throw new Error("Playlist not find");
		}
		for (const entry of res.MediaContainer.Metadata) {
			if (entry.title.toLowerCase().includes(query.toLowerCase())) {
				this.loadPlaylist(entry.key, message, random, entry.smart);
				message.reply(`The playlist "${entry.title}" has been loaded.`);
				return ;
			}
		}
		
		
	}

	/**
	 *
	 */
	async loadPlaylist(key, message, random=false, smart=false) {
		try {
			const res = await this.plex.query(key);
			let tracks = res.MediaContainer.Metadata || [];

			// Only smart playlists: one like "All Music" pulls in every book chapter, while a
			// hand-made playlist holding a book was built that way on purpose.
			const isSmart = (v) => v === true || v === 1 || v === '1';
			if (isSmart(smart) || isSmart(res.MediaContainer.smart)) {
				const { music, books } = longForm.partition(tracks);
				tracks = music;
				if (books.length) message.reply(`📚 Skipped ${books.length} audiobook track${books.length === 1 ? '' : 's'} in this smart playlist.`);
			}

			for (const track of tracks) {
				this.songQueue.push(this.trackToMusic(track));
			}

			if (random) {
				let h = 0;
				if (this.isPlaying)
					h = 1;

				for(let i = h; i < this.songQueue.length; i++) {
					const j = getRandomNumber(this.songQueue.length -1) + h;
					const inter = this.songQueue[j];
					this.songQueue[j] = this.songQueue[i];
					this.songQueue[i] = inter;
				}
			}

			if(!this.isPlaying) {
				this.playSong(message);
			}
		} catch (err) {
			logger.error('loadPlaylist failed:', err);
		}
	}

	/**
	 *
	 */
	async findAlbum(query, message) {
		// Album : type = 9
		const res = await this.findTracksOnPlex(query, 0, 10, 9);
		const albums = (res.MediaContainer && res.MediaContainer.Metadata) || [];
		const album = albums.find(a => !longForm.isLongFormAlbum(a));
		if (!album && albums.length) {
			message.reply(longForm.onlyBooksLine(albums));
			return;
		}
		try {
			const key = album.key;
			this.loadAlbum(key, message);
		} catch (err) {
			throw new Error('The album was not found.');
		}
		const passed = albums.slice(0, albums.indexOf(album));
		const bookLine = passed.length ? longForm.redirectLine(longForm.worksFor(passed)) : '';
		if (bookLine) message.reply(bookLine);
	}

	/**
	 *
	 */
	async loadAlbum(key, message) {
		try {
			const res = await this.plex.query(key);
			const tracks = longForm.partition(res.MediaContainer.Metadata).music;

			for (const track of tracks) {
				this.songQueue.push(this.trackToMusic(track));
			}

			if(!this.isPlaying) {
				this.playSong(message);
			}
		} catch (err) {
			logger.error('loadAlbum failed:', err);
		}
	}

	/**
	 *
	 */
	async findSong(query, offset, pageSize, message) {
		try {
			const res = await this.findTracksOnPlex(query, offset, pageSize);
			// Numbers in the reply index this.tracks (!playsong, playlist choice), so it holds only
			// the music hits; paging still advances by the raw page, or !nextpage repeats hits.
			const { music, books } = longForm.partition(res.MediaContainer.Metadata);
			this.tracks = music;

			const resultSize = res.MediaContainer.size;
			this.plexQuery = query; // set query for !nextpage
			this.plexOffset = this.plexOffset + resultSize; // set paging

			// Hits excluded only by a podcast's artist map to no work; beside music the fallback
			// would claim the listed songs are audiobooks, so it is kept for the no-music reply.
			const bookLine = books.length
				? longForm.redirectLine(longForm.worksFor(books), music.length ? longForm.ALSO_PREFIX : longForm.ONLY_PREFIX) || (music.length ? '' : longForm.fallbackLine(books))
				: '';
			// A full raw page may hide songs on the next one, so a lone song among chapters is
			// offered for choice rather than auto-queued, and an all-chapter page keeps the paging hint.
			const morePages = books.length > 0 && resultSize >= pageSize;
			let messageLines = '\n';
			let artist = '';
			if (music.length == 1 && offset == 0 && !morePages) {
				// songKey = 0;
				// add song to queue
				this.addToQueue(0, this.tracks, message);
				if (bookLine) message.reply(bookLine);
			}
			else if (music.length > 1 || (music.length == 1 && books.length)) {
				for (let t = 0; t < this.tracks.length; t++) {
					if ('originalTitle' in this.tracks[t]) {
						artist = this.tracks[t].originalTitle;
					}
					else {
						artist = this.tracks[t].grandparentTitle;
					}
					messageLines += language.BOT_FIND_SONG_INFO_MUSIC.format({index : t+1, artist : artist, title : this.tracks[t].title}) + '\n';
				}
				if (bookLine) messageLines += bookLine + '\n';
				messageLines += language.BOT_FIND_SONG_INFO.format({commandPrefix: this.config.commandPrefix});
				message.reply(messageLines);
			}
			else if (bookLine) {
				message.reply(morePages ? `${bookLine}\n**${this.config.commandPrefix}nextpage** if the music you want is not in this page.` : bookLine);
			}
			else {
				message.reply(language.BOT_FIND_SONG_ERROR);
			}
		} catch(err) {
			logger.error('findSong failed:', err);
		};
	}

	/**
	 *
	 */
	addToQueue(songNumber, tracks, message) {
		if (songNumber > -1){
			let key = tracks[songNumber].Media[0].Part[0].key;
			let artist = '';
			let title = tracks[songNumber].title;
			const album = tracks[songNumber].parentTitle;
			if ('originalTitle' in tracks[songNumber]) {
				artist = tracks[songNumber].originalTitle;
			}
			else {
				artist = tracks[songNumber].grandparentTitle;
			}

			this.songQueue.push({'artist' : artist, 'title': title, 'album': album, 'key': key});
			if (!this.isPlaying) {
				this.playSong(message)
			} else {
				message.reply(language.BOT_ADDTOQUEUE_SUCCES.format({artist : artist, title : title}));
			}

		}
		else {
			message.reply(language.BOT_ADDTOQUEUE_FAIL);
		}
	}

	/**
	 * Fetch a track's audio from Plex, repairing a dead key if that is what went wrong.
	 *
	 * `fetch` does not throw on 404, and Plex answers a dead part key with an HTML error page,
	 * so without the `ok` check that page became the audio stream: it ended instantly, the player
	 * went Idle, and the queue advanced. A 47-track playlist drained in about ten seconds with
	 * nothing logged anywhere, because nothing had failed in a way JavaScript noticed.
	 *
	 * A key dies whenever the file behind it moves, which a re-scan or a drive changing letter
	 * both do. The title and artist are the durable half of a saved track, so a 404 is treated as
	 * "look it up again" rather than as "gone".
	 *
	 * @returns {Promise<Response|null>} a response with a real body, or null when the track
	 *   cannot be played and the user has been told
	 */
	async openPlexStream(track, message) {
		const attempt = async (key) => {
			try {
				const res = await fetch(PLEX_PLAY_START + key + PLEX_PLAY_END);
				return res.ok ? res : { failed: true, status: res.status };
			} catch (err) {
				return { failed: true, status: (err && err.message) || 'network error' };
			}
		};

		const first = await attempt(track.key);
		if (!first.failed) return first;

		logger.warn(`Plex refused "${track.title}" (${first.status}); looking the track up again`);
		const found = await plexResolve.resolveKey(this, track);
		if (found && found.key && found.key !== track.key) {
			const second = await attempt(found.key);
			if (!second.failed) {
				// Kept on the queue entry so a replay of this track uses the working key too.
				track.key = found.key;
				commandLog.recordEvent('track-key-repaired', {
					title: track.title, artist: track.artist, playlist: track.playlist || null
				});
				logger.info(`Repaired the Plex key for "${track.title}"`);
				// Saved back where it came from, so the search is paid once rather than on every
				// play. Failure here is not worth interrupting playback for.
				if (track.playlist) {
					plexResolve.persistKey(this.config.playlistsDir, track.playlist, track, found.key)
						.then(saved => { if (saved) logger.info(`Updated ${track.playlist}.playlist with the new key`); })
						.catch(() => {});
				}
				return second;
			}
		}

		this.noteUnplayable(track, first.status, message);
		return null;
	}

	/**
	 * Report a track that cannot be played, without turning a broken library into 47 messages.
	 *
	 * The first few say what happened, because one bad track in a good playlist is worth naming.
	 * Past that the channel learns nothing from repetition, so the rest are counted and reported
	 * once when playback stops.
	 */
	noteUnplayable(track, status, message) {
		if (!this.unplayable) this.unplayable = [];
		this.unplayable.push({ title: track.title, artist: track.artist, status });
		commandLog.recordEvent('track-unplayable', {
			title: track.title, artist: track.artist, status, playlist: track.playlist || null
		});
		logger.warn(`Could not play "${track.title}" by ${track.artist}: Plex said ${status}`);

		if (this.unplayable.length <= 3 && message && message.channel) {
			const label = track.title ? `**${track.title}**` : 'a track';
			message.channel.send(
				`⚠️ Could not fetch ${label} from Plex (${status}). Skipping.`
			).catch(() => {});
		}
	}

	/** Advance past a track that could not be fetched, ending playback if it was the last one. */
	skipUnplayable(message) {
		this.songQueue.shift();
		if (this.songQueue.length > 0) {
			this.playSong(message);
			return;
		}
		this.isPlaying = false;
		this.reportUnplayable(message);
		this.emit('finish', message);
		this.playbackCompletion(message);
	}

	/** One summary for everything that was skipped, once the queue is done. */
	reportUnplayable(message) {
		const skipped = this.unplayable || [];
		this.unplayable = [];
		if (skipped.length <= 3 || !message || !message.channel) return;

		const statuses = [...new Set(skipped.map(s => s.status))].join(', ');
		message.channel.send(
			`⚠️ ${skipped.length} tracks could not be fetched from Plex (${statuses}). ` +
			`That usually means the files have moved and the library needs a re-scan.`
		).catch(() => {});
	}

	/**
	 * Take the songs at the head of the queue that the Plex Media game calls locked for everyone
	 * listening (this.autoskip) off the queue, and report them once (reportLocked).
	 *
	 * Called before a run takes its guards, joins or downloads, and loops over the whole stretch: a
	 * run per skipped song would nest on the stack, which 1,700 in a row overflowed on Node 24. What a
	 * check sets off stands, as superseded() lets it: a newer run plays on, and a stop takes the song
	 * it was meant for off the queue as a stopped track goes.
	 * @returns {boolean} true when this run is done: playback ended, or a newer run took over
	 */
	skipLocked(message, channel) {
		const check = this.autoskip;
		if (typeof check !== 'function') return false;
		let listeners = [];
		try {
			listeners = this.voiceListeners(channel.guild, channel.id);
		} catch (_) {}
		if (listeners.length === 0) return false;
		// Every check of this stretch gets the same object, so the game can read what it needs once for
		// the stretch rather than once a song.
		const stretch = {};
		const skipped = [];
		while (this.songQueue.length > 0) {
			const head = this.songQueue[0];
			if (!apMediaAutoskip.skippable(head)) break;
			const run = this.playRun;
			const stops = this.stopGeneration;
			let why = null;
			try {
				why = check(head, listeners, stretch);
			} catch (err) {
				logger.warn('The locked-song check failed, so the song plays:', (err && err.message) || err);
			}
			if (this.playRun !== run) {
				this.reportLocked(skipped, message);
				return true;
			}
			if (this.stopGeneration !== stops) {
				if (this.songQueue[0] === this.stoppedEntry) {
					this.stopsHandled = this.stopGeneration;
					this.songQueue.shift();
				}
				continue;
			}
			if (this.songQueue[0] !== head) continue;
			if (!why) break;
			this.songQueue.shift();
			skipped.push({ title: head.title, artist: head.artist, slots: why.slots, playlists: why.playlists });
		}
		this.reportLocked(skipped, message);
		if (this.songQueue.length > 0) return false;
		// An older run still loading its track stands down, rather than end playback a second time.
		this.playRun++;
		this.isPlaying = false;
		this.reportUnplayable(message);
		this.emit('finish', message);
		this.playbackCompletion(message);
		return true;
	}

	/**
	 * Act on a skip or stop that landed while an earlier run was still joining or downloading, for
	 * the track still at the head, which that run, replaced by this one, never acts on.
	 *
	 * A stop whose entry is still queued behind another head, as when a Hitster turn unshifts its clip
	 * in front (commands/hitster.js), stays owed in owedStops until that entry reaches the head. The
	 * turn ends its clip with a stop of its own, which moves stopGeneration and stoppedEntry on to the
	 * clip, so the entry cannot wait in those. One that leaves the queue first is dropped.
	 *
	 * @returns {boolean} true when the stop emptied the queue and ended playback
	 */
	takeOwedStop(message) {
		for (const entry of this.owedStops) {
			if (!this.songQueue.includes(entry)) this.owedStops.delete(entry);
		}
		if (this.stopsHandled !== this.stopGeneration) {
			this.stopsHandled = this.stopGeneration;
			if (this.songQueue.includes(this.stoppedEntry)) this.owedStops.add(this.stoppedEntry);
		}
		const head = this.songQueue[0];
		if (!head || !this.owedStops.has(head)) return false;
		this.owedStops.delete(head);
		seek.takeSeek(head);
		if (seek.afterTrack(this.songQueue) === 'replay') return false;
		this.songQueue.shift();
		if (this.songQueue.length > 0) return false;
		this.playRun++;
		this.isPlaying = false;
		this.reportUnplayable(message);
		this.emit('finish', message);
		this.playbackCompletion(message);
		return true;
	}

	/**
	 * One line in the channel playback talks in, and one 'track-locked' event, for a stretch of songs
	 * skipped as locked. The stretch runs inside the previous track's Idle, so a disk write per song
	 * would hold up the whole bot for as long as the stretch is long.
	 */
	reportLocked(skipped, message) {
		if (skipped.length === 0) return;
		const line = apMediaAutoskip.lineFor(skipped);
		commandLog.recordEvent('track-locked', apMediaAutoskip.eventFor(skipped));
		logger.info(line);
		if (message.channel) {
			message.channel.send({ content: line, allowedMentions: { parse: [] } }).catch(() => {});
		}
	}

	/**
	 * Where the next track should play.
	 *
	 * Stay in the channel we are already connected to — queueing a song shouldn't drag the bot
	 * across channels mid-playlist — but only while that connection is actually alive. The old
	 * code cached `voiceChannel` and only ever re-read it when null, so a channel the bot had
	 * since been dropped from was reused forever, and the "are you in a voice channel?" check was
	 * skipped because the cached value was still truthy.
	 */
	pickVoiceChannel(message) {
		const status = this.conn && this.conn.state && this.conn.state.status;
		const live = status === VoiceConnectionStatus.Ready
			|| status === VoiceConnectionStatus.Signalling
			|| status === VoiceConnectionStatus.Connecting;
		if (live && this.voiceChannel) return this.voiceChannel;

		// `member.voice` is always a VoiceState in discord.js v14 — never null — so the channel
		// itself is what says whether they're actually in one.
		const fromMember = message && message.member && message.member.voice
			? message.member.voice.channel
			: null;
		return fromMember || null;
	}

	/**
	 * Join `channel` (music's `this.voiceChannel` unless an audiobook passes its own), first
	 * destroying any connection for the guild that is not Ready, an earlier run's unfinished join
	 * included.
	 *
	 * joinVoiceChannel hands back an existing connection for the guild as-is. If that one is
	 * disconnected or destroyed it never reaches Ready, so entersState waits the full timeout and
	 * then aborts — the AbortError that used to escape as an unhandled rejection.
	 *
	 * The channel is read once, up front: while the join waits, a newer run can replace
	 * `this.voiceChannel`, and its failure can clear it.
	 */
	async openConnection(channel = this.voiceChannel) {
		const guildId = channel.guild.id;
		const existing = getVoiceConnection(guildId);
		if (existing && existing.state && existing.state.status !== VoiceConnectionStatus.Ready) {
			try { existing.destroy(); } catch (_) {}
		}

		const connection = joinVoiceChannel({
			channelId: channel.id,
			guildId,
			adapterCreator: channel.guild.voiceAdapterCreator
		});
		voiceHealth.watchConnection(connection, { channelId: channel.id });

		const startedAt = Date.now();
		try {
			await entersState(connection, VoiceConnectionStatus.Ready, 30_000);
		} catch (error) {
			commandLog.recordEvent('voice-join-failed', {
				channel: channel.name,
				channelId: channel.id,
				replacedDeadConnection: !!existing,
				waitedMs: Date.now() - startedAt,
				error: (error && error.message) || String(error)
			});
			try { connection.destroy(); } catch (_) {}
			throw error;
		}
		commandLog.recordEvent('voice-joined', {
			channel: channel.name,
			channelId: channel.id,
			replacedDeadConnection: !!existing,
			tookMs: Date.now() - startedAt
		});
		return connection;
	}

	/**
	 * Put playback back to a state the next command can recover from.
	 *
	 * The queue is deliberately kept: the tracks are still what the user asked for. What has to go
	 * is the belief that we are playing them — `isPlaying` left true meant every later `!play`
	 * just queued silently and nothing ever started, which is what "the bot stopped responding"
	 * actually was.
	 */
	failPlayback(message, error) {
		logger.error('Playback could not start:', (error && error.stack) || error);
		commandLog.recordEvent('playback-failed', {
			channel: this.voiceChannel && this.voiceChannel.name,
			channelId: this.voiceChannel && this.voiceChannel.id,
			queueDepth: this.songQueue.length,
			error: (error && error.message) || String(error)
		});

		this.isPlaying = false;
		this.waitForStart = false;
		this.waitForStartMessage = null;
		this.voiceChannel = null;
		if (this.conn) {
			try { this.conn.destroy(); } catch (_) {}
			this.conn = null;
		}

		if (message && message.channel && typeof message.channel.send === 'function') {
			const queued = this.songQueue.length;
			message.channel.send(
				`⚠️ I couldn't get into the voice channel, so playback stopped.` +
				(queued ? ` ${queued} track${queued === 1 ? '' : 's'} are still queued — join a channel and run \`${this.config.commandPrefix}play\` to pick up where this left off.` : '')
			).catch(() => {});
		}
	}

	/**
	 * Whether music owns, or is about to own, this bot's voice. isPlaying alone misses a first
	 * track that is still joining or opening its stream: it is set only once the stream is open.
	 *
	 * The dispatcher is left out on purpose. A player stopped while Buffering stays non-Idle until
	 * ffmpeg's output turns readable, up to a minute behind a deep seek, but stop() has already
	 * destroyed the connection, so it holds no voice. Counting it would refuse `/book play` right
	 * after a `!stop`.
	 */
	musicBusy() {
		if (this.loadingRuns > 0 || this.waitForStart || this.workingTask > 0) return true;
		if (this.conn && this.conn.state && this.conn.state.status !== VoiceConnectionStatus.Destroyed) return true;
		return !!this.isPlaying;
	}

	/**
	 * The ids of the people who can hear a voice channel: humans in it who are not deafened.
	 *
	 * Read from guild.voiceStates.cache, as helpers/bookEngine.js's voiceSnapshot does: the bot has
	 * no GuildMembers intent, so channel.members misses anyone whose member is not cached. Keyed by
	 * the cache's own keys, since a VoiceState's id is its user's id.
	 */
	voiceListeners(guild, channelId) {
		const ids = [];
		const cache = guild && guild.voiceStates && guild.voiceStates.cache;
		if (!cache || typeof cache[Symbol.iterator] !== 'function') return ids;
		const botId = this.client && this.client.user && this.client.user.id;
		for (const [key, vs] of cache) {
			if (!vs || vs.channelId !== channelId) continue;
			const id = String(key);
			const user = vs.member && vs.member.user;
			if (id === botId || (user && user.bot)) continue;
			if (vs.deaf || vs.selfDeaf || vs.serverDeaf) continue;
			ids.push(id);
		}
		return ids;
	}

	/**
	 * @param {'skip'|'stop'|null} [cause] a person's cut of the song: 'skip' from commands/skip.js and
	 *   'stop' from commands/stop.js only. Hitster, the Plex Media trap runner, a received death and
	 *   the shutdown stop with none, and the Plex Media game sends a DeathLink death for none of those.
	 */
	stop(cause = null) {
		// A runPlayback still waiting on the join or the download has no player yet for this to
		// stop, so it checks these once the wait is over.
		this.stopGeneration++;
		this.stoppedEntry = this.songQueue[0];
		this.stopCause = cause === 'skip' || cause === 'stop' ? cause : null;
		// Before the unpause below, which every paused player gets.
		this.stopPaused = this.isPaused;
		// With nothing left to play, playback is over now rather than when the stopped player goes
		// Idle. A player still buffering gets there only once ffmpeg's output turns readable or its
		// download fails, seconds later behind a deep seek, and until then a !play only queued its
		// track, which that late Idle then ended as if it had played.
		if (this.songQueue.length === 0) this.isPlaying = false;
		// destroy() (not disconnect()) so discord.js drops the connection from its
		// per-guild registry. A disconnect()-ed connection lingers in a half-dead
		// state; the next joinVoiceChannel returns that corpse, entersState(Ready)
		// waits 30s, then aborts with an AbortError that surfaces as an unhandled
		// rejection. Nulling this.conn forces a fresh connection next play.
		if (this.conn) {
			try { this.conn.destroy(); } catch (_) {}
			this.conn = null;
		}
		// The next track gets a player of its own, which starts unpaused.
		this.isPaused = false;
		if (this.dispatcher) {
			// A paused player ignores an unforced stop until it is unpaused, so the queue waited for
			// !resume. Unpaused first, it goes Idle in its own time like a playing one. Not forced:
			// that goes Idle inside this call and starts the next track, and a second stop straight
			// after, which !hitster stop makes, then stopped that track too. The unpause emits
			// Playing again, which runPlayback's listener ignores after a player's first.
			try {
				if (this.dispatcher.state.status === AudioPlayerStatus.Paused) this.dispatcher.unpause();
				this.dispatcher.stop();
			} catch (_) {}
		}
	}

	/**
	 * Why a music player went Idle before its track's end, which 'track-heard' carries: the cause of
	 * the latest stop, 'kick' for the bot disconnected from the channel in Discord, or null.
	 *
	 * Null for any cut once a person has moved the bot: the run's connection then names another
	 * channel, and the cut would fall on the people in the run's channel, who heard nothing after the
	 * move (a paused song survives a move and plays on in the new channel at the next !resume). Each
	 * channel the gateway names for the bot goes into the connection's joinConfig (@discordjs/voice's
	 * addStatePacket), which keeps the last one through a disconnect, so a kick after the move reads
	 * the same.
	 *
	 * The kick: @discordjs/voice reads a voice socket closed with 4014 as Disconnected, and discord.js
	 * keeps the bot's VoiceState on a disconnect with its channel set to none. A person's move of the
	 * bot names the new channel, and a dropped gateway session leaves the old one, so neither is a
	 * kick. A missing entry means discord.js rebuilt the guild's voice list or the bot left the guild.
	 * Which of Discord's two reports of a disconnect comes first was never seen live: should the
	 * socket's close come before the gateway's, the cache still names the run's channel here, and the
	 * 'voice-close' event shows it.
	 * @returns {{cut: ('skip'|'stop'|'kick'|null), paused: boolean}}
	 */
	idleCut({ natural, failed, stopped, connection, channel, closedPaused }) {
		if (natural || failed || seek.afterTrack(this.songQueue) === 'replay') return { cut: null, paused: false };
		const joinedId = connection && connection.joinConfig ? connection.joinConfig.channelId : null;
		if (joinedId != null && String(joinedId) !== String(channel.id)) return { cut: null, paused: false };
		if (stopped) return { cut: this.stopCause, paused: this.stopPaused };
		const state = connection && connection.state;
		if (state && state.status === VoiceConnectionStatus.Disconnected && state.closeCode === 4014) {
			const own = this.ownVoiceState(channel);
			if (own && own.channelId == null) return { cut: 'kick', paused: closedPaused };
		}
		return { cut: null, paused: false };
	}

	/** The bot's own VoiceState in the channel's guild cache, or null when it holds none. */
	ownVoiceState(channel) {
		const botId = this.client && this.client.user && this.client.user.id;
		const cache = channel && channel.guild && channel.guild.voiceStates && channel.guild.voiceStates.cache;
		if (!botId || !cache || typeof cache.get !== 'function') return null;
		return cache.get(botId) || null;
	}

	/**
	 * One 'voice-close' event at an Idle whose run's connection reads Disconnected, whatever the cut:
	 * nothing else logs the bot's own voice state, and voiceHealth's lines need voiceHealthEnabled.
	 * recordEvent drops null values, so each unknown is written as a word.
	 */
	noteVoiceClose(connection, channel, cut) {
		const state = connection && connection.state;
		if (!state || state.status !== VoiceConnectionStatus.Disconnected) return;
		const own = this.ownVoiceState(channel);
		commandLog.recordEvent('voice-close', {
			reason: VoiceConnectionDisconnectReason[state.reason] || 'none',
			closeCode: state.closeCode ?? 'none',
			runChannelId: channel && channel.id ? String(channel.id) : 'none',
			botChannelId: own ? (own.channelId ? String(own.channelId) : 'left') : 'none',
			cut: cut || 'none'
		});
	}

	/**
	 * Call onClose when the run's connection enters Disconnected, kept as this.closeWatch. A
	 * connection without events (the plain stand-ins of the Bot tests) gets no listener.
	 */
	watchClose(connection, onClose) {
		if (!connection || typeof connection.on !== 'function') return null;
		const listener = (oldState, newState) => {
			if (!newState || newState.status !== VoiceConnectionStatus.Disconnected) return;
			if (oldState && oldState.status === VoiceConnectionStatus.Disconnected) return;
			onClose();
		};
		try {
			connection.on('stateChange', listener);
		} catch (err) {
			logger.warn('Could not watch the voice connection for a disconnect:', (err && err.message) || err);
			return null;
		}
		this.closeWatch = { connection, listener };
		return this.closeWatch;
	}

	dropCloseWatch() {
		const watch = this.closeWatch;
		this.closeWatch = null;
		if (!watch || !watch.connection || typeof watch.connection.removeListener !== 'function') return;
		try {
			watch.connection.removeListener('stateChange', watch.listener);
		} catch (_) {}
	}

	/**
	 * The audio for a Plex track started `ms` in.
	 *
	 * createAudioResource spawns its own ffmpeg for a plain stream and takes no extra arguments,
	 * so a seek brings an ffmpeg that already outputs Ogg/Opus and voice only demuxes it. With
	 * ffmpeg-static, which has libopus, that is also how normal tracks are encoded.
	 *
	 * `pipeline` so a download failing mid-track ends the track at once, as voice's own pipeline
	 * does for a normal track. Its callback is empty because every stop ends it with a premature
	 * close, and readstream's own listener already logs a failed download.
	 *
	 * prism kills ffmpeg only while its stdin is open, so a stop after the whole download has gone
	 * in would leave it blocked writing to a stdout nobody reads.
	 */
	seekResource(readstream, ms) {
		const seeker = new FFmpeg({ args: seek.seekArgs(ms) });
		pipeline(readstream, seeker, () => {});
		const resource = createAudioResource(seeker, { inputType: StreamType.OggOpus });
		resource.playStream.once('close', () => {
			if (seeker.process) seeker.process.kill('SIGKILL');
		});
		return resource;
	}
	/**
	 *
	 */
	/**
	 * Start (or continue) playback. Never rejects: every caller is fire-and-forget — queue
	 * advances, timers, command handlers — so a throw here became an unhandled rejection that
	 * left `isPlaying` stuck true and the bot accepting commands while playing nothing.
	 */
	async playSong(message) {
		this.loadingRuns++;
		try {
			await this.runPlayback(message);
		} catch (error) {
			this.failPlayback(message, error);
		} finally {
			this.loadingRuns--;
		}
	}

	async runPlayback(message) {

		if (message == null || message.member == null) {
			if (message && message.channel) {
				message.channel.send("The bot cannot see who sent the message, and therefore cannot connect to the voice channel.");
			}
			return;
		}

		if (this.books && this.books.blocksMusic(message)) {
			// The producer has already queued its track. Left true, isPlaying would make every later
			// producer queue silently, and waitForStart would restart a run the gate just refused.
			this.isPlaying = false;
			this.waitForStart = false;
			this.waitForStartMessage = null;
			return;
		}

		const channel = this.pickVoiceChannel(message);

		if (!channel) {
			// Nothing is playing and the requester isn't in a channel: keep the queue, drop the
			// belief that playback is under way, and say which of the two is missing.
			this.isPlaying = false;
			const queued = this.songQueue.length;
			message.channel.send(
				`🔇 Join a voice channel first — I don't know where to play this.` +
				(queued ? ` ${queued} track${queued === 1 ? '' : 's'} are waiting in the queue.` : '')
			);
			return;
		}
		// Set only once a channel is found: a run still joining relies on it to stay in its channel
		// at the next track.
		this.voiceChannel = channel;

		if (this.voiceChannel) {
			this.emit('will play', message);
			if(this.workingTask > 0){
				this.isPlaying = true;
				this.waitForStart = true;
				this.waitForStartMessage = message;
			} else {
				// Before the join and the download, so a song locked for everyone here costs neither.
				if (this.takeOwedStop(message) || this.skipLocked(message, channel)) return;
				// Read again after each await below. A skip or stop landing in one has no player of
				// this run's to stop, and the queue or a newer run may have moved on meanwhile.
				const run = ++this.playRun;
				const generation = this.stopGeneration;
				const track = this.songQueue[0];

				let announced = false;
				// Arrow fuction to be played after a song is finished.
				let dispatcherFunc = () => {
					const next = seek.afterTrack(this.songQueue);
					if (next === 'replay') {
						// Only a track that reached Playing has been announced. One replayed before
						// that, by a seek or by a skip on a loop that never started, still needs it.
						if (announced) this.songQueue[0].played = true;
						this.playSong(message);
						return;
					}
					this.songQueue.shift();
					if (next === 'next') {
						this.playSong(message);
						return;
					}
					// no songs left in queue, continue with playback completion events
					this.isPlaying = false;
					this.reportUnplayable(message);
					this.emit('finish', message);
					this.playbackCompletion(message);
				};
				const superseded = () => {
					// A second !play before anything played, or a Hitster clip, started a run of
					// its own. Only the newest acts, or one skip would advance the queue twice.
					if (this.playRun !== run) return true;
					const head = this.songQueue[0];
					if (this.stopGeneration !== generation && head === this.stoppedEntry) {
						// The stop was meant for this entry, so the queue moves on as it would have
						// when its player went Idle. That includes a Hitster clip loading over music:
						// the stop also stopped the music's player, whose Idle leaves the queue to
						// this run. A seek still waiting on this download would turn that into a
						// replay and swallow a skip.
						this.stopsHandled = this.stopGeneration;
						seek.takeSeek(track);
						dispatcherFunc();
						return true;
					}
					if (head === track) return false;
					// The queue changed under this run: cleared or its head removed before anything
					// played, or refilled after a !stop. Carry on from what is there now.
					if (head) this.playSong(message);
					else dispatcherFunc();
					return true;
				};

				let joined;
				try {
					joined = await this.openConnection();
				} catch (error) {
					// A newer run's openConnection destroyed this run's unfinished join, which then
					// only times out. Failing here would destroy that run's connection mid-track.
					if (this.playRun !== run) return;
					// A !skip of the head while the join hung is this run's to take, since no player of
					// its own will ever go Idle. A skip of the only track then ends below as quietly as
					// a !stop, and a failed join counts only the tracks after the skipped one.
					if (this.stopGeneration !== generation && this.songQueue[0] === this.stoppedEntry) {
						this.stopsHandled = this.stopGeneration;
						seek.takeSeek(this.songQueue[0]);
						if (seek.afterTrack(this.songQueue) !== 'replay') this.songQueue.shift();
					}
					// A !stop that emptied the queue while the join hung already said playback stopped,
					// and has no queue left to keep. A !skip that leaves tracks keeps them, so its failed
					// join still reports and keeps the rest for the next !play.
					if (this.stopGeneration !== generation && this.songQueue.length === 0) {
						superseded();
						return;
					}
					throw error;
				}
				if (this.playRun !== run) {
					// A newer run's openConnection destroys a join still unfinished, but one whose locked
					// songs ended playback (skipLocked) joined nothing, so this join lands holding voice
					// for no one. A connection the bot already held is the newer run's as well.
					if (joined !== this.conn) {
						try { joined.destroy(); } catch (_) {}
					}
					return;
				}
				this.conn = joined;
				if (superseded()) return;

				let readstream;
				let seekMs = 0;
				if(this.songQueue[0].key) {
					const response = await this.openPlexStream(track, message);
					if (superseded()) {
						if (response && response.body) response.body.cancel().catch(() => {});
						return;
					}
					// Nothing playable, and the user has already been told why. Move on rather
					// than handing 85 bytes of HTML to the audio player, which is what used to
					// drain a whole playlist in ten seconds without a word in the log.
					if (!response) {
						this.skipUnplayable(message);
						return;
					}
					readstream = Readable.from(response.body, {highWaterMark: 20971520});
					seekMs = seek.takeSeek(track);
				} else {
					readstream = ytdl(this.songQueue[0].url, { format: 'audioonly', quality: config.youtube_quality || 'highestaudio' });
				}
				this.isPlaying = true;
				commandLog.recordEvent('track-start', {
					title: this.songQueue[0] && this.songQueue[0].title,
					artist: this.songQueue[0] && this.songQueue[0].artist,
					queueDepth: this.songQueue.length,
					channel: this.voiceChannel && this.voiceChannel.name,
					seekMs: seekMs || null
				});
				// 20 971 520 bits = 20Mb

				// Tear down any prior AudioPlayer + readstream before replacing them.
				// Without this, re-entry through waitForStart -> endWorking -> playSong
				// (or a forced replay) leaves the previous player subscribed with handler
				// closures pinning the ~20MB read buffer alive.
				if (this.dispatcher) {
					try { this.dispatcher.removeAllListeners(); } catch (_) {}
					try { this.dispatcher.stop(true); } catch (_) {}
				}
				// That player's Idle, which drops its run's close listener, never runs now, and runs
				// share a Ready connection.
				this.dropCloseWatch();
				// With its listeners gone, that Idle clears nothing. A Hitster clip replaces paused
				// music this way, and the player built below starts unpaused.
				this.isPaused = false;
				if (this.readstream) {
					try { this.readstream.destroy(); } catch (_) {}
				}
				this.readstream = readstream;

				// Bot.stop() stops this.dispatcher, so until a newer run replaces this player, every
				// stop from here on is a stop of this one.
				const stopsBefore = this.stopGeneration;
				const stopped = () => this.stopGeneration !== stopsBefore;
				// Read by this run's Idle. A paused player outlives its connection's close and goes
				// Idle only once someone resumes it, so whether a kick came while it was paused is
				// noted at the close.
				let streamFailed = false;
				let closedPaused = false;
				const closeWatch = this.watchClose(joined, () => { closedPaused = this.isPaused; });
				// Who could hear this track when it started. 'track-heard' credits only the people
				// there at both ends, so joining for the last second of a song earns nothing.
				let startListeners = null;
				this.dispatcher = createAudioPlayer({
					behaviors: {
						noSubscriber: NoSubscriberBehavior.Stop,
						maxMissedFrames: Math.round(maxTransmissionGap / 20),
					},
				});
				voiceHealth.watchPlayer(this.dispatcher, { kind: 'music' });
				// Neither the download's 'finish' nor its 'end' may end a track. ytdl's stream, like
				// ffmpeg, emits 'finish' once the whole download has been written in, with about a
				// megabyte of audio still buffered ahead of the player: 2.5 minutes at lowestaudio.
				// 'end' comes once ffmpeg has read it all, still about 30 s before the audio runs out.
				this.dispatcher.on(AudioPlayerStatus.Idle, (oldState) => {
					// Read before dispatcherFunc: it moves the queue on, and after the last track
					// playbackCompletion clears this.voiceChannel. playbackDuration counts only audio
					// that went out (from the seek point after a !seek), so a seek near the end does not
					// pass for a listen. readableEnded tells the stream's end from a stop, and survives
					// voice destroying the stream just before this runs.
					const natural = !!oldState?.resource?.playStream?.readableEnded;
					const { cut, paused } = this.idleCut({ natural, failed: streamFailed, stopped: stopped(), connection: joined, channel, closedPaused });
					const heard = {
						entry: track,
						heardMs: oldState?.resource?.playbackDuration ?? 0,
						startMs: seekMs || 0,
						natural,
						guildId: channel.guild?.id ?? null,
						channelId: channel.id,
						startListeners: startListeners || [],
						cut,
						paused
					};
					this.noteVoiceClose(joined, channel, cut);
					if (this.closeWatch === closeWatch) this.dropCloseWatch();
					readstream.destroy();
					// A paused player goes Idle too, when its stream fails or stops being readable.
					this.isPaused = false;
					// A stopped player can go Idle seconds after the stop, when the queue may no longer be
					// its own. It ends the stopped entry only while that is still the head and no newer
					// run has started. A Hitster clip loading when the stop landed acts on it in
					// superseded(), and a track queued after !stop, with a run of its own or without one
					// (a requester outside voice, !artist between album lookups), is not this player's.
					if (stopped() && (this.playRun !== run || this.songQueue[0] !== this.stoppedEntry)) return;
					if (stopped()) this.stopsHandled = this.stopGeneration;
					dispatcherFunc()
					// Last, so no listener can change what plays next. This runs inside the AudioPlayer's
					// state setter, so listeners defer their work, and a throw would escape into voice's
					// audio cycle.
					try {
						this.emit('track-heard', heard);
					} catch (err) {
						logger.warn('A track-heard listener failed:', (err && err.message) || err);
					}
				})
				this.dispatcher.on(AudioPlayerStatus.Playing, () => {
					if (startListeners === null) {
						try {
							startListeners = this.voiceListeners(channel.guild, channel.id);
						} catch (_) {
							startListeners = [];
						}
					}
					// unpause() moves the player from Paused back to Playing, which emits this again.
					if (announced) return;
					// A player stopped while still buffering reaches Playing anyway once ffmpeg's output
					// turns readable, and goes Idle only after that. Announced, the stopped track, or
					// one queued since, got live controls while nothing played. Left unannounced, a
					// loop or seek replay of it is announced when it plays.
					if (stopped()) return;
					announced = true;
					const head = this.songQueue[0];
					if(head && !head.played) {
						let embedObj = this.songToEmbedObject(head);
						message.channel.send({
							content: language.BOT_PLAYSONG_SUCCES,
							embeds: [embedObj],
							components: [playbackButtons.buildRow(this)]
						}).catch((err) => logger.warn('Now-playing message failed:', (err && err.message) || err));
					}
				});
				// No dispatcherFunc here. The AudioPlayer emits 'error' only for a resource whose stream
				// failed, then sets itself Idle for that resource in the same call, so the Idle handler
				// above runs it. Running it here too dropped the next track unplayed. Voice skips that
				// Idle if this handler throws or changes the player's state.
				this.dispatcher.on('error', (err) => {
					logger.error('AudioPlayer error:', err.message || err);
					try { readstream.destroy(); } catch (_) {}
					// The user already stopped this track, and the head may be one queued since, which
					// then plays. That stop keeps its cause.
					if (stopped()) return;
					streamFailed = true;
					const failed = this.songQueue[0];
					const label = failed && failed.title ? `**${failed.title}**` : 'this track';
					if (message && message.channel) {
						message.channel.send(`⚠️ Playback failed for ${label}. Skipping.`).catch(() => {});
					}
				});
				readstream.on('error', (err) => logger.error('Read stream error:', err));
				/*
				.on('start', () => {
						if(!this.songQueue[0].played) {
							let embedObj = this.songToEmbedObject(this.songQueue[0]);
							message.channel.send({ content: language.BOT_PLAYSONG_SUCCES, embeds: [embedObj] });
						}
					})
				*/
				const resource = seekMs > 0
					? this.seekResource(readstream, seekMs)
					: createAudioResource(readstream);
				this.dispatcher.play(resource, {
					inputType: StreamType.OggOpus,
				})
				this.conn.subscribe(this.dispatcher);
				
			}
		} else {
				message.reply(language.BOT_PLAYSONG_FAIL)
		}
	}

	/**
	 *
	 */
	songToEmbedObject(song) {
		const embedObj = 
			{
				color: 4251856,
				fields:
				[
					{
						name: language.TITLE,
						value: song.title,
						inline: true
					},
					{
						name: language.ARTIST,
						value: song.artist,
						inline: true
					},
				],
				footer: {
					text: language.NUMBER_MUSIC_IN_QUEUE.format({number : this.songQueue.length, plurial : (this.songQueue.length > 1 ? 's' : '')})
				},
			};
		if (song.album) {
			embedObj.fields.push(					{
				name: language.ALBUM,
				value: song.album,
				inline: true
			})
		}
		return embedObj;
	}

	/**
	 *
	 */
	async playbackCompletion(message) {
		if(!this.isPlaying) {
			if(this.conn){
					try { this.conn.destroy(); } catch (_) {}
					this.conn = null;
			}
			if(this.voiceChannel) {
					//await this.voiceChannel.leave();
					this.voiceChannel = null;
			}
		}
	}

	/**
	 *
	 */
	async addToPlaylist(playlistName, track, message) {
		const playlistFile = this.config.playlistsDir + playlistName + '.playlist';
		// On-disk playlist JSON keys (musiques/nom/titre/artiste) are intentionally left in their
		// original form to avoid breaking existing playlist files. Code-level names are English.
		fs.readFile(playlistFile, 'utf8', async (err, data) => {
			if (err){
					await message.reply(language.OPEN_PLAYLIST_ERROR);
					throw err;
			}
			const playlist = JSON.parse(data);
			playlist.musiques.push(track);
			const json = JSON.stringify(playlist);
			fs.writeFile(playlistFile, json, 'utf8', async (err, written, string) => {
					if(err) {
							await message.reply(language.WRITTING_PLAYLIST_ERROR);
							throw err;
					}
					message.reply(language.ADD_SONG_TO_PLAYLIST_SUCCES.format({title : track.titre, artist : track.artiste, playlist_name : playlist.nom}));
			});
		});
	}

	/**
	 *
	 */
	async destroy(){
		await this.playbackCompletion(null);
	}

	/**
	 *
	 */
	async getLibrariesList() {
		const res = await this.plex.query('/library/sections');
		const retour = [];
		for(let library of res.MediaContainer.Directory){
			if(library.type == 'artist'){
				retour.push({name: library.title, key: library.key, mood : await this.loadMood(library.key)});
			}
		}
		return retour;
	}
};

async function youtubeURLToMusic(youtubeURL) {
	const songInfo = await ytdl.getInfo(query);
	return {'artist' : songInfo.videoDetails.author.name , 'title': songInfo.videoDetails.title, 'url': songInfo.videoDetails.video_url};
}

module.exports = Bot;
