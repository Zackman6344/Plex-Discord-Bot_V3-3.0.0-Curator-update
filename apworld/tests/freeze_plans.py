# apworld/tests/freeze_plans.py
# Writes apworld/tests/fixtures/world_<version>_plans.json: what one world release's own modules make
# of its seeds, which test_pure.py holds every later world to. world_0_4_0_plans.json holds nine
# seeds; world 0.4.1's file carries those nine and adds six (RELEASES).
#
# The !ap next worker rebuilds this PC's seeds with whatever world is installed, so a list without a
# later release's options has to plan, name and number exactly as its own release did. Each file
# takes world_0_3_0_plans.json's shape and the seeds of the file before it: each seed's slots
# (options and entries as the YAML holds them), its unit names, and sha256 digests of its plans,
# unit ids, location names and ids, data package and slot_data. A slot may also hold
# exclude_locations, real location names as make_room_for_exclusions reads them once the registry
# exists: the slot's own watches, tracks and finishes among them deal its pool again through
# exclude_main, which wave 5 rewrites.
# Run it on a release's untouched modules only, before the next release changes any of them, once
# RELEASES holds that release's commit:
#   py -3.13 -O -s -S -B apworld/tests/freeze_plans.py

import hashlib
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import make_plan_cases  # noqa: E402
import purelib  # noqa: E402

# test_pure.py's frozen tests build slot_data with the same list_info and clock.
INFO = {"created_at": 1731200000, "label": "Frozen list"}
GENERATED_AT = 1731300000
DIGESTS = ("plans", "unit_id", "location_name", "location_id", "package", "slot_data")


def guid(kind, n):
	return f"plex://{kind}/5d77{n:020x}"


def movie(rk, title, year, d):
	"""A matched movie as the builder writes it, its Plex guid for id."""
	return {"k": "movie", "id": guid("movie", rk), "rk": rk, "g": guid("movie", rk), "t": title, "y": year, "d": d}


def season(show, srk, sn, count, d, first):
	"""A whole season as the builder writes it, each episode's Plex guid for id."""
	return [{"k": "episode", "id": guid("episode", first + en), "rk": first + en, "g": guid("episode", first + en),
	         "sh": show, "sid": guid("show", srk), "srk": srk, "sn": sn, "en": en, "t": f"Episode {en}", "d": d}
	        for en in range(1, count + 1)]


def playlist_at_one(pl, title, songs):
	"""A playlist cut at songs_per_unlock 1 as the builder cuts it: a part a song, each track's index its
	place in the whole playlist."""
	return [{"k": "mix", "id": f"pl:{pl}:{n}", "pl": pl, "part": n, "t": f"{title} Part {n}", "d": d,
	         "tr": [[pl * 100 + n, n, name, d, pl * 1000 + n, artist]]} for n, (name, artist, d) in enumerate(songs, 1)]


def book(rk, work, title, author, parts, **series):
	"""series: 8.15's se, sq and sc, which its builder writes after au."""
	return {"k": "book", "id": f"book:{work}", "w": work, "t": title, "au": author, **series, "d": sum(parts),
	        "pa": [[rk * 100 + n, rk * 1000 + n, d] for n, d in enumerate(parts, 1)]}


def album(rk, artist, title, year, tracks):
	"""A matched album as the builder writes it, its Plex guid for id. tracks: [(name, ms)]."""
	return {"k": "album", "id": guid("album", rk), "rk": rk, "g": guid("album", rk), "ar": artist, "t": title, "y": year,
	        "d": sum(d for _name, d in tracks),
	        "tr": [[rk * 100 + n, n, name, d, rk * 1000 + n] for n, (name, d) in enumerate(tracks, 1)]}


def saved_pl(name):
	"""The number of a playlist the bot saved (8.17, D50): 10,000,000,000 plus the first 4 bytes of the
	SHA-256 of its name in lower case, above every Plex rating key."""
	return 10_000_000_000 + int.from_bytes(hashlib.sha256(name.lower().encode("utf-8")).digest()[:4], "big")


def playlist_cut(pl, title, songs, size, first_rk):
	"""A playlist cut at songs_per_unlock size as the builder cuts it, each song keeping its library rating
	key and its place in the whole playlist. songs: [(name, artist, ms)]."""
	tracks = [[first_rk + n, n, name, d, (first_rk + n) * 10, artist] for n, (name, artist, d) in enumerate(songs, 1)]
	chunks = [tracks[i:i + size] for i in range(0, len(tracks), size)]
	return [{"k": "mix", "id": f"pl:{pl}:{k}", "pl": pl, "part": k, "t": f"{title} Part {k}",
	         "d": sum(track[3] for track in chunk), "tr": chunk} for k, chunk in enumerate(chunks, 1)]


def new_seeds():
	"""The four seeds 08-wave5.md 8.1 adds to the 0.3.0 file's five, in its order."""
	road = make_plan_cases.ROAD_AT_3
	harbor = movie(2101, "Harbor Lights", 2016, 6960000)
	keepers = season("Lighthouse Keepers", 2200, 1, 6, 2700000, 2200)
	night = playlist_at_one(2400, "Night Drive", [
		("Overpass", "Low Beam", 214000), ("Tail Lights", "The Signals", 187000), ("Exit Twelve", "Mile Markers", 241000),
		("Rest Stop", "Low Beam", 199000), ("Cruise Control", "The Signals", 226000), ("Fog Lamps", "Mile Markers", 173000),
		("Underpass", "Low Beam", 252000), ("Dashboard Glow", "The Signals", 205000), ("Off Ramp", "Mile Markers", 231000),
		("Toll Bridge", "Low Beam", 194000), ("Night Shift", "The Signals", 218000), ("Home Stretch", "Mile Markers", 263000),
	])
	crossing = book(2601, "ines-varga/short-crossing", "Short Crossing", "Ines Varga", [6600000])
	atlas = book(2603, "tomas-reyes/atlas-of-winter", "Atlas of Winter", "Tomas Reyes", [13170000] * 4)
	saga = "The Ember Saga"
	return [
		# make_plan_cases.py's case at 3 songs per unlock, its parts out of order, beside a show.
		{"name": "songs at 3 beside a show", "slots": [{
			"options": {"songs_per_unlock": 3, "timesanity_albums": 2, "episodes_per_unlock": 2, "starting_unlocks": 2},
			"entries": [road[2], make_plan_cases.movie(9, "A Film", 7200000), road[0],
			            *make_plan_cases.show("rk:96", 96, "Show I", [(1, 1), (1, 2), (1, 3)]), road[1]],
		}]},
		# The second list shares a film, a season and the playlist with the first, and its two excluded
		# mains each take a useful item's place, so one main more or fewer deals another pool.
		{"name": "live-shaped", "slots": [
			{"options": {"songs_per_unlock": 1, "timesanity_strict": True, "locked_watches": "ignore",
			             "goal_percent": 100, "snack_bar_trades": 3},
			 "entries": [harbor, movie(2102, "Paper Moons", 2019, 6240000), movie(2103, "The Long Field", 2001, 8100000),
			             *keepers, *season("Small Hours", 2300, 1, 4, 1320000, 2300),
			             *season("Small Hours", 2300, 2, 4, 1320000, 2310), *night]},
			{"options": {"songs_per_unlock": 1, "starting_unlocks": 1},
			 "entries": [harbor, movie(2104, "Glass Garden", 2021, 6600000), *keepers, *night],
			 "exclude_locations": ["Watch Glass Garden (2021)", "Night Drive Part 3 #01 Mile Markers - Exit Twelve"]},
		]},
		{"name": "books with series fields", "slots": [{"options": {}, "entries": [
			movie(2501, "Lantern Night", 2012, 5700000),
			book(2502, "mara-holt/ash-tide", "Ash Tide", "Mara Holt", [3600000, 3600000, 2400000], se=saga, sq=2, sc=3),
			book(2503, "mara-holt/ember-tales", "Ember Tales", "Mara Holt", [5400000], se=saga),
			book(2504, "mara-holt/kindling", "Kindling", "Mara Holt", [4200000, 4200000], se=saga, sq=1, sc=3),
			book(2505, "mara-holt/wildfire", "Wildfire", "Mara Holt", [3000000] * 4, se=saga, sq=3, sc=3),
		]}]},
		# The second list shares two of the books and excludes two finishes, the case Book Progress's
		# exclude_main has to deal as 0.4.0 did while the option is off.
		{"name": "books only", "slots": [
			{"options": {"timesanity_books": 30, "starting_unlocks": 1},
			 "entries": [crossing, book(2602, "ines-varga/the-salt-road", "The Salt Road", "Ines Varga", [4800000] * 2),
			             atlas]},
			{"options": {"timesanity_books": 60},
			 "entries": [crossing, atlas, book(2604, "ines-varga/quiet-harbor", "Quiet Harbor", "Ines Varga", [2700000]),
			             book(2605, "tomas-reyes/northern-lines", "Northern Lines", "Tomas Reyes", [9000000] * 2),
			             book(2606, "june-park/a-year-of-rain", "A Year of Rain", "June Park", [12400000] * 3)],
			 "exclude_locations": ["Finish Atlas of Winter", "Finish Northern Lines"]},
		]},
	]


def seeds_0_4_1():
	"""The six seeds 08-wave5.md 8.19 gives world 0.4.1's freeze (0.4.2's first step): Book Series Order on,
	Book Progress at 2, 10 and 20 stages, a list short of room, checkpoints open to anything, excluded mains
	and a saved playlist at songs_per_unlock 3. The plan figures in the comments are 0.4.1's."""
	coast = "The Glass Coast"
	frost = "The Frost Line"
	ferryman = book(3401, "ines-varga/the-ferryman", "The Ferryman", "Ines Varga", [6600000])
	marsh = book(3402, "ines-varga/salt-marsh", "Salt Marsh", "Ines Varga", [4800000] * 2)
	atlas = book(3403, "tomas-reyes/the-winter-atlas", "The Winter Atlas", "Tomas Reyes", [13170000] * 4)
	radio = playlist_cut(saved_pl("Late Night Radio"), "Late Night Radio", [
		("Blue Hour", "The Lamplighters", 212000), ("Static Bloom", "Low Orbit", 187000),
		("Empty Platform", "The Lamplighters", 233000), ("Neon Rain", "Vela", 201000), ("Overnight", "Low Orbit", 244000),
		("Last Call", "Vela", 176000), ("Streetlight Hum", "The Lamplighters", 219000), ("Morning Bus", "Low Orbit", 238000),
	], 3, 3600)
	return [
		# P 1 and 2 stages: one series of four numbers (2.5 among them) listed out of order, a book of it with
		# no number and one of no series, each starting open, and a film dealt the one starting unlock.
		{"name": "series order with book progress at 2 stages", "slots": [{
			"options": {"book_series_order": True, "book_progress": True, "book_progress_stages": 2, "starting_unlocks": 1},
			"entries": [movie(3107, "Night Ferry", 2015, 6300000),
			            book(3102, "rhea-okafor/salt-and-signal", "Salt and Signal", "Rhea Okafor", [3600000] * 2, se=coast,
			                 sq=2),
			            book(3103, "rhea-okafor/interlude-at-sea", "Interlude at Sea", "Rhea Okafor", [2700000], se=coast,
			                 sq=2.5),
			            book(3101, "rhea-okafor/harbor-glass", "Harbor Glass", "Rhea Okafor", [5400000], se=coast, sq=1),
			            book(3105, "rhea-okafor/shore-stories", "Shore Stories", "Rhea Okafor", [3600000], se=coast),
			            book(3104, "rhea-okafor/the-far-shore", "The Far Shore", "Rhea Okafor", [4500000] * 2, se=coast, sq=3),
			            book(3106, "omar-feld/quiet-rooms", "Quiet Rooms", "Omar Feld", [7800000])],
		}]},
		# P 9 and 10 stages beside an album of 12 tracks, the books' checkpoints every 20 minutes.
		{"name": "book progress at 10 stages, checkpoints open to anything", "slots": [{
			"options": {"book_progress": True, "checkpoint_items": "anything", "timesanity_books": 20},
			"entries": [album(3201, "The Wicks", "Lanterns", 2011, [(f"Lantern {n}", 150000 + n * 5000) for n in range(1, 13)]),
			            book(3202, "lena-marsh/the-tidewater", "The Tidewater", "Lena Marsh", [6000000]),
			            book(3203, "lena-marsh/north-of-noon", "North of Noon", "Lena Marsh", [6900000] * 2),
			            book(3204, "paul-ines/the-long-winter", "The Long Winter", "Paul Ines", [12300000] * 3)],
		}]},
		# P 19 and 20 stages beside two albums, where stages 18 and 19 of the long book hold no checkpoint.
		{"name": "book progress at 20 stages", "slots": [{
			"options": {"book_progress": True, "book_progress_stages": 20},
			"entries": [album(3301, "Dune Radio", "Static", 2009, [(f"Static {n}", 160000 + n * 4000) for n in range(1, 13)]),
			            book(3303, "mira-solberg/a-year-at-sea", "A Year at Sea", "Mira Solberg", [18000000] * 2),
			            album(3302, "Dune Radio", "Signal", 2012, [(f"Signal {n}", 170000 + n * 3000) for n in range(1, 13)]),
			            book(3304, "mira-solberg/harbor-notes", "Harbor Notes", "Mira Solberg", [2700000])],
		}]},
		# The first list, three books alone, has room for 3 of the 9 Book Progress it asks for (4 stages); the
		# second shares them and adds one, room for 4, and its two excluded finishes leave 2 (3 stages).
		{"name": "books short of room and excluded finishes", "slots": [
			{"options": {"book_progress": True}, "entries": [ferryman, marsh, atlas]},
			{"options": {"book_progress": True, "starting_unlocks": 1},
			 "entries": [ferryman, atlas, book(3404, "june-park/small-rain", "Small Rain", "June Park", [2700000]), marsh],
			 "exclude_locations": ["Finish The Winter Atlas", "Finish Small Rain"]},
		]},
		# The exclusion takes the one Book Progress, so the series gives its own start back and is dealt two as
		# with the option off: P 0, S 2, W 1 (owner question 19).
		{"name": "a series whose excluded finish takes its book progress", "slots": [{
			"options": {"book_series_order": True, "book_progress": True},
			"entries": [book(3501, "kai-renner/first-frost", "First Frost", "Kai Renner", [4200000], se=frost, sq=1),
			            book(3502, "kai-renner/deep-frost", "Deep Frost", "Kai Renner", [4800000], se=frost, sq=2),
			            book(3503, "kai-renner/thaw", "Thaw", "Kai Renner", [5400000], se=frost, sq=3)],
			"exclude_locations": ["Finish Deep Frost"],
		}]},
		# A playlist the bot saved, its parts listed 2, 1, 3, beside a film and a book at 5 stages (P 4).
		{"name": "a saved playlist at 3 songs per unlock", "slots": [{
			"options": {"songs_per_unlock": 3, "timesanity_albums": 2, "book_progress": True, "book_progress_stages": 5},
			"entries": [radio[1], movie(3611, "Last Train", 2018, 5700000), radio[0],
			            book(3612, "noor-hale/the-night-shift", "The Night Shift", "Noor Hale", [6000000] * 2), radio[2]],
		}]},
	]


def digest(value):
	text = json.dumps(value, sort_keys=True, ensure_ascii=True, separators=(",", ":"))
	return hashlib.sha256(text.encode("ascii")).hexdigest()


def freeze(seed, pure, version):
	plans = [pure.plan.plan_slot(pure.entries.parse_entries(slot["entries"]), pure.plan.plan_options(slot["options"]))
	         for slot in seed["slots"]]
	registry = pure.registry.Registry(list(enumerate(plans, 1)))
	for plan, slot in zip(plans, seed["slots"]):
		excluded = set(slot.get("exclude_locations", ()))
		count = sum(1 for pe in plan.entries for key, _n in pe.main if registry.location_name[key] in excluded)
		if count != len(excluded):
			raise SystemExit(f"{seed['name']}: exclude_locations names {len(excluded)} locations, but only {count} of "
			                 "them are the slot's own watches, tracks and finishes")
		if count:
			before = pure.plan.summary(plan)
			pure.plan.exclude_main(plan, count)
			if pure.plan.summary(plan) == before:
				raise SystemExit(f"{seed['name']}: its exclusions deal the pool as it was, so they would hold exclude_main "
				                 "to nothing")
	# From world 0.4.1 on, stage_generate_early counts Book Progress again once every list's exclusions are
	# dealt, which can take a list's to none; world 0.4.0's registry has no such pass.
	if hasattr(registry, "count_progress"):
		registry.count_progress(list(enumerate(plans, 1)))
	info = pure.entries.parse_list_info(INFO)
	now = {
		"plans": [pure.plan.summary(plan) for plan in plans],
		"unit_id": registry.unit_id,
		"location_name": registry.location_name,
		"location_id": registry.location_id,
		"package": pure.datapackage.build_package(registry),
		"slot_data": [pure.slotdata.build_slot_data(plan, registry, info, version, GENERATED_AT) for plan in plans],
	}
	return {"name": seed["name"], "slots": seed["slots"], "unit_name": registry.unit_name,
	        "sha256": {part: digest(now[part]) for part in DIGESTS}}


def render(made_by, seeds):
	lines = ["{", f'\t"made_by": {json.dumps(made_by)},', '\t"seeds": [']
	for i, seed in enumerate(seeds):
		lines += [
			"\t\t{",
			f'\t\t\t"name": {json.dumps(seed["name"])},',
			f'\t\t\t"slots": {json.dumps(seed["slots"], separators=(",", ":"))},',
			f'\t\t\t"unit_name": {json.dumps(seed["unit_name"])},',
			f'\t\t\t"sha256": {json.dumps(seed["sha256"])}',
			"\t\t}" + ("," if i < len(seeds) - 1 else ""),
		]
	lines += ["\t]", "}"]
	return "\n".join(lines) + "\n"


# What each release freezes: the file whose seeds it carries, the commit its untouched modules are taken
# at and the seeds it adds. A release's commit is its deploy's, which the next release's build sets before
# its first step runs this; until then the release cannot be frozen by mistake from modules still changing.
RELEASES = {
	"0.4.0": {"earlier": "world_0_3_0_plans.json", "commit": "8617ad8", "seeds": new_seeds},
	"0.4.1": {"earlier": "world_0_4_0_plans.json", "commit": None, "seeds": seeds_0_4_1},
}


def main():
	pure = purelib.load()
	version = pure.constants.WORLD_VERSION
	release = RELEASES.get(version)
	if release is None:
		raise SystemExit(f"These modules are world {version}, which RELEASES does not freeze: each file holds what its "
		                 "release's untouched modules made, so later modules never write one again.")
	if release["commit"] is None:
		raise SystemExit(f"Set RELEASES[{version!r}]['commit'] to world {version}'s deploy commit first.")
	out = os.path.join(purelib.HERE, "fixtures", f"world_{version.replace('.', '_')}_plans.json")
	with open(os.path.join(purelib.HERE, "fixtures", release["earlier"]), encoding="utf-8") as handle:
		earlier = [{"name": seed["name"], "slots": seed["slots"]} for seed in json.load(handle)["seeds"]]
	made_by = f"world {version} ({release['commit']}): plan.py, registry.py, slotdata.py and datapackage.py"
	text = render(made_by, [freeze(seed, pure, version) for seed in earlier + release["seeds"]()])
	with open(out, "w", encoding="ascii", newline="\n") as handle:
		handle.write(text)
	print(f"wrote {out}")


if __name__ == "__main__":
	main()
