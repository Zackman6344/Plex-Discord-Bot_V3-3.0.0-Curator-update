# apworld/tests/make_plan_cases.py
# Writes test/fixtures/apmedia/plan_cases.json: plan.py's answers for the JS twin (helpers/apMediaPlan.js).
#
# Each case is {name, options, entries, expect}. options holds every option of the table in
# constants.py by its YAML name, entries are YAML entries exactly as the bot writes them, and expect
# is plan.summary() of the plan:
#   {C, S, W, N_main, N_checkpoints, goal_count,
#    FF, RC, F, T,                               Fast Forwards, Remote Controls, the filler slots and
#                                                the traps among them
#    BP, stages, S_books,                        world 0.4.1: the Book Progress, the stages every
#                                                audiobook opens in (0 without), the books' own starts
#    displaced,                                  with book_progress on only: how many fewer Wild
#                                                Tickets, Fast Forwards and Remote Controls the list
#                                                gets than with it off
#    traps: {buffering: n, ...}                  by trap key, in TRAPS order
#    snacks: {Popcorn: n, ...}                   by name, in SNACKS order; F - T in all
#    units: [{key, steps, start, prefix}]        in order of first appearance in entries
#    entries: [{key, unit, step, main, checkpoints, stages}]}  in YAML order; main counts the entry's
#                                                watch, finish or track locations, checkpoints lists
#                                                its checkpoint minutes, stages (a book's, while
#                                                stages is above 0) the stage of each
# test_pure.py fails when the file and plan.py disagree. After a deliberate change to plan.py, run
#   py -3.13 -O -s -S -B apworld/tests/make_plan_cases.py
# and commit the new file with the change.

import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import purelib  # noqa: E402

OUT = os.path.join(purelib.REPO, "test", "fixtures", "apmedia", "plan_cases.json")


def movie(rk, title, d, y=2000):
	return {"k": "movie", "id": f"rk:{rk}", "rk": rk, "t": title, "y": y, "d": d}


def episode(rk, show, sid, srk, sn, en, d=1320000):
	return {"k": "episode", "id": f"rk:{rk}", "rk": rk, "t": f"Episode {en}", "sh": show, "sid": sid, "srk": srk,
	        "sn": sn, "en": en, "d": d}


def album(rk, artist, title, tracks):
	tr = [[rk * 100 + n, n, name, d, rk * 1000 + n] for n, (name, d) in enumerate(tracks, 1)]
	return {"k": "album", "id": f"plex://album/{rk}", "rk": rk, "g": f"plex://album/{rk}", "ar": artist,
	        "t": title, "y": 2001, "d": sum(d for _name, d in tracks), "tr": tr}


def mix(pl, part, title, tracks):
	tr = [[pl * 100 + n, n, name, d, pl * 1000 + n, artist] for n, (name, artist, d) in enumerate(tracks, 1)]
	return {"k": "mix", "id": f"pl:{pl}:{part}", "pl": pl, "part": part, "t": title,
	        "d": sum(d for _name, _artist, d in tracks), "tr": tr}


def parts_of(pl, title, tracks, size):
	"""A playlist cut as /apmedia yaml cuts it: parts of size tracks, "<title> Part <k>" when there are several."""
	chunks = [tracks[i:i + size] for i in range(0, len(tracks), size)]
	return [mix(pl, k, f"{title} Part {k}" if len(chunks) > 1 else title, chunk) for k, chunk in enumerate(chunks, 1)]


def book(work, title, author, parts):
	pa = [[7000 + n, 8000 + n, d] for n, d in enumerate(parts, 1)]
	return {"k": "book", "id": f"book:{work}", "w": work, "t": title, "au": author, "d": sum(parts), "pa": pa}


def series_book(work, title, author, parts, series, number=None):
	"""A book of a series as the bot writes one (world 0.4.1): se and sq after au, sq only with a number."""
	entry = {"k": "book", "id": f"book:{work}", "w": work, "t": title, "au": author, "se": series}
	if number is not None:
		entry["sq"] = number
	entry.update(d=sum(parts), pa=[[7000 + n, 8000 + n, d] for n, d in enumerate(parts, 1)])
	return entry


# Two series, listed out of their order, a book of one of them with no number and a book of none.
TWO_SERIES = [
	series_book("mara-holt/ash-tide", "Ash Tide", "Mara Holt", [5400000, 3600000], "The Ember Saga", 2),
	series_book("ida-moss/road-two", "Road Two", "Ida Moss", [7200000], "The Long Road", 2),
	series_book("mara-holt/kindling", "Kindling", "Mara Holt", [6600000], "The Ember Saga", 1),
	series_book("mara-holt/ember-tales", "Ember Tales", "Mara Holt", [2700000], "The Ember Saga"),
	series_book("ida-moss/road-one", "Road One", "Ida Moss", [4800000], "The Long Road", 1),
	book("ida-moss/lantern", "Lantern", "Ida Moss", [3000000]),
	series_book("mara-holt/wildfire", "Wildfire", "Mara Holt", [9000000], "The Ember Saga", 3),
]
# Audiobooks of 110, 160 and 878 minutes.
THREE_BOOKS = [book("jane-austen/pride", "Pride", "Jane Austen", [6600000]),
               book("j-r-r-tolkien/hobbit", "Hobbit", "J. R. R. Tolkien", [9600000]),
               book("ann-lee/atlas", "Atlas", "Ann Lee", [26340000, 26340000])]
# One copy and 12 places: room for 9 Book Progress beside a few audiobooks.
ROOMY_ALBUM = album(50, "Band", "Roomy", [(f"Track {n}", 200000) for n in range(1, 13)])


def show(sid, srk, name, episodes, rk=1000):
	"""episodes: [(season, episode)] in the order the YAML lists them."""
	return [episode(rk + i, name, sid, srk, sn, en) for i, (sn, en) in enumerate(episodes)]


SEVEN = [(2, 3), (1, 1), (1, 2), (2, 1), (1, 3), (1, 4), (2, 2)]
MIX_TRACKS = [(f"Song {n}", f"Artist {n % 4}", 150000 + n * 1000) for n in range(1, 16)]
# Eight songs and an interlude under 30 s, cut at 3: parts of 3, 3 and 3, the last ending in the interlude.
ROAD_AT_3 = parts_of(40, "Road Trip", MIX_TRACKS[:8] + [("Interlude", "Artist 0", 20000)], 3)
# Six 100-minute films at 15 minutes: 6 watches and 30 checkpoints, 3 unlocks in the pool.
SIX_FILMS = [movie(n, f"Film {n}", 6000000) for n in range(1, 7)]
NO_TRAPS = {"buffering_weight": 0, "rights_expired_weight": 0, "commercial_break_weight": 0,
            "shuffle_mode_weight": 0, "rewind_weight": 0, "intermission_weight": 0, "slow_motion_weight": 0}


def cases():
	return [
		("movies at the defaults", {}, [
			movie(1, "Long Film", 102 * 60000),
			movie(2, "Short Film", 90 * 60000),
			movie(3, "Unknown Length", 0),
		]),
		("the 0.9 cut at 15 minutes", {"timesanity_movies": 15}, [
			movie(1, "Exactly At The Cut", 1000000),
			movie(2, "One Past The Cut", 1000001),
			movie(3, "One Short Of The Cut", 999999),
		]),
		("the 0.9 cut at 10 minutes", {"timesanity_movies": 10}, [
			movie(1, "One Hundred Minutes", 6000000),
			movie(2, "One Hundred Minutes Plus", 6000001),
		]),
		("episodes, three per unlock", {"episodes_per_unlock": 3}, show("plex://show/a", 50, "Show A", SEVEN)),
		("episodes, one per unlock", {"episodes_per_unlock": 1}, show("plex://show/a", 50, "Show A", SEVEN)),
		("episodes, twelve per unlock", {"episodes_per_unlock": 12}, show("plex://show/a", 50, "Show A", SEVEN)),
		("episodes with specials", {"episodes_per_unlock": 2},
		 show("rk:60", 60, "Show B", [(1, 1), (0, 2), (1, 2), (0, 1), (1, 3)])),
		("season mode", {"tv_unlock": "season"},
		 show("plex://show/c", 70, "Show C", [(3, 1), (1, 1), (0, 1), (1, 2), (3, 2), (3, 3)])
		 + show("plex://show/d", 80, "Show D", [(2, 1), (2, 2)], rk=2000)
		 + [movie(9, "A Film", 7200000)]),
		("album with short tracks", {"timesanity_albums": 2}, [
			album(30, "An Artist", "An Album", [("Exactly Thirty", 30000), ("Just Short", 29999),
			                                    ("Long One", 200000), ("Skit", 15000)]),
		]),
		("a playlist mix on the albums timer", {"timesanity_albums": 10}, [
			mix(40, 1, "Road Trip Part 1", MIX_TRACKS),
		]),
		("three books, one starting unlock", {"starting_unlocks": 1}, [
			book("author-a/book-one", "Book One", "Author A", [3600000, 2700000]),
			book("author-a/book-two", "Book Two", "Author A", [5400000]),
			book("author-b/book-three", "Book Three", "Author B", [1800000, 1800000, 1800000]),
		]),
		("starting copies round robin", {"starting_unlocks": 7, "episodes_per_unlock": 1, "timesanity_episodes": 0},
		 show("rk:91", 91, "Show E", [(1, n) for n in range(1, 6)])
		 + show("rk:92", 92, "Show F", [(1, n) for n in range(1, 6)], rk=2000)
		 + [movie(9, "A Film", 7200000)]),
		("starting copies from a long list", {"starting_unlocks": 1, "timesanity_movies": 0},
		 [movie(100 + n, f"Film {n:03}", 6000000) for n in range(120)]),
		("a single title", {}, [movie(1, "Only Film", 6000000)]),
		("wild tickets clamped", {"episodes_per_unlock": 1, "wild_tickets": 20, "timesanity_episodes": 0},
		 show("rk:93", 93, "Show G", [(1, n) for n in range(1, 6)])),
		("no wild tickets", {"wild_tickets": 0}, [movie(n, f"Film {n}", 6000000) for n in range(1, 5)]),
		("goal of three at 80 percent", {"goal_percent": 80}, [movie(n, f"Film {n}", 0) for n in range(1, 4)]),
		("goal of one at 1 percent", {"goal_percent": 1}, [movie(1, "Film", 0)]),
		("goal of fifty at 80 percent", {"goal_percent": 80, "timesanity_movies": 0},
		 [movie(n, f"Film {n}", 0) for n in range(1, 51)]),
		("everything mixed", {"timesanity_movies": 15, "timesanity_episodes": 10, "timesanity_albums": 5,
		                      "timesanity_books": 30, "episodes_per_unlock": 2, "starting_unlocks": 2}, [
			movie(1, "A Film", 8160000),
			*show("plex://show/h", 94, "Show H", [(1, 1), (1, 2), (1, 3)]),
			album(31, "Band", "Record", [("Intro", 20000), ("Song", 240000), ("Outro", 180000)]),
			mix(41, 2, "Party Part 2", MIX_TRACKS[:4]),
			book("author-c/novel", "Novel", "Author C", [7200000, 3600000]),
		]),
		("timesanity off", {"timesanity_movies": 0, "timesanity_episodes": 0, "timesanity_albums": 0,
		                    "timesanity_books": 0}, [
			movie(1, "A Film", 8160000),
			*show("plex://show/h", 94, "Show H", [(1, 1), (1, 2)]),
			book("author-c/novel", "Novel", "Author C", [7200000]),
		]),
		("traps at 40 percent", {"trap_percentage": 40}, SIX_FILMS),
		("every filler slot a trap, equal weights", {"trap_percentage": 100, **{key: 1 for key in NO_TRAPS}},
		 SIX_FILMS),
		("snack variety off", {"snack_variety": False, "trap_percentage": 10}, SIX_FILMS),
		("a weight of 0 never gains a trap", {"trap_percentage": 17, **NO_TRAPS, "rights_expired_weight": 3,
		                                      "rewind_weight": 1}, SIX_FILMS),
		("useful items clamped by the room the unlocks leave", {"starting_unlocks": 5, "wild_tickets": 1,
		                                                        "fast_forwards": 3, "remote_controls": 10},
		 [movie(n, f"Film {n}", 6000000) for n in range(1, 11)]),
		("a playlist at 1 song per unlock", {"songs_per_unlock": 1, "starting_unlocks": 2},
		 parts_of(40, "Road Trip", MIX_TRACKS[:5], 1)),
		("a playlist at 3 songs per unlock, its parts out of order, beside a show",
		 {"songs_per_unlock": 3, "timesanity_albums": 2, "episodes_per_unlock": 2, "starting_unlocks": 2},
		 [ROAD_AT_3[2], movie(9, "A Film", 7200000), ROAD_AT_3[0], *show("rk:96", 96, "Show I", [(1, 1), (1, 2), (1, 3)]),
		  ROAD_AT_3[1]]),
		("two playlists at 15 songs per unlock", {"songs_per_unlock": 15, "starting_unlocks": 1, "trap_percentage": 20},
		 parts_of(40, "Road Trip", MIX_TRACKS * 3, 15) + parts_of(41, "Party", MIX_TRACKS[:4], 15)),
		("book series: two series and a book with no number", {"book_series_order": True, "starting_unlocks": 2},
		 TWO_SERIES),
		("book series off: the same list", {"book_series_order": False, "starting_unlocks": 2}, TWO_SERIES),
		# Two narrations of number 2 by title, then by list place; the astral title after U+FFFD, as Python
		# orders code points and JS's < does not.
		("book series: a tie by title and a 2.5", {"book_series_order": True, "timesanity_books": 20}, [
			series_book("tie/b-narration", "B Narration", "Ann Lee", [4200000], "Tide", 2),
			series_book("tie/closing", "Closing", "Ann Lee", [3600000], "Tide", 3),
			series_book("tie/a-narration", "A Narration", "Ann Lee", [4500000], "Tide", 2),
			series_book("tie/interlude", "Interlude", "Ann Lee", [1500000], "Tide", 2.5),
			series_book("tie/opening", "Opening", "Ann Lee", [3900000], "Tide", 1),
			series_book("tie/astral", chr(0x1F3AC) + " Cut", "Ann Lee", [2400000], "Tide", 4),
			series_book("tie/fffd", chr(0xFFFD) + " Cut", "Ann Lee", [2400000], "Tide", 4),
		]),
		("book series: one series at starting_unlocks 3", {"book_series_order": True, "starting_unlocks": 3},
		 [series_book(f"mara-holt/ember-{n}", f"Ember {n}", "Mara Holt", [3600000 * n], "The Ember Saga", n)
		  for n in (4, 2, 1, 3)]),
		# Book Progress (world 0.4.1). Two films leave room for 4 of the 9 asked for, so 5 stages.
		("book progress: three books beside two movies, short of room", {"book_progress": True},
		 [movie(1, "A Film", 6000000), movie(2, "Another Film", 5400000), *THREE_BOOKS]),
		("book progress: three books alone, short of room", {"book_progress": True}, THREE_BOOKS),
		("book progress: a series with Book Series Order", {"book_progress": True, "book_series_order": True,
		                                                    "book_progress_stages": 5, "starting_unlocks": 1},
		 [TWO_SERIES[0], TWO_SERIES[2], TWO_SERIES[3], TWO_SERIES[6], ROOMY_ALBUM, movie(3, "A Film", 7200000)]),
		# A 100-minute book at 10 stages: minutes 10 to 80 in stages 1 to 8, minute 10 on the first seam, stage 9
		# empty and the finish alone in stage 10.
		("book progress: a seam and an empty stage 9", {"book_progress": True, "timesanity_books": 10},
		 [book("ann-lee/seam", "Seam", "Ann Lee", [6000000]), ROOMY_ALBUM]),
		("book progress: a zero-length book", {"book_progress": True, "book_progress_stages": 3},
		 [book("ann-lee/empty", "Empty", "Ann Lee", [0]), movie(4, "A Film", 7200000)]),
		("book progress on, no audiobook", {"book_progress": True}, SIX_FILMS[:3]),
	]


def _useful(plan):
	return plan.wild + plan.fast_forwards + plan.remote_controls


def build_cases():
	pure = purelib.load()
	out = []
	for name, options, entries in cases():
		full = pure.plan.plan_options(options)
		parsed = pure.entries.parse_entries(entries)
		plan = pure.plan.plan_slot(parsed, full)
		expect = pure.plan.summary(plan)
		if full["book_progress"]:
			# The builder's reply says how many of the three Book Progress takes the place of (owner question 20).
			expect["displaced"] = _useful(pure.plan.plan_slot(parsed, {**full, "book_progress": False})) - _useful(plan)
		out.append({"name": name, "options": full, "entries": entries, "expect": expect})
	return out


def _one(value):
	return json.dumps(value, ensure_ascii=False, separators=(", ", ": "))


def _rows(lines, key, rows, indent, last):
	lines.append(f'{indent}"{key}": [')
	for i, row in enumerate(rows):
		lines.append(f"{indent}\t{_one(row)}{',' if i < len(rows) - 1 else ''}")
	lines.append(f"{indent}]{'' if last else ','}")


def render(built):
	lines = ["["]
	for c, case in enumerate(built):
		expect = case["expect"]
		lines.append("\t{")
		lines.append(f'\t\t"name": {_one(case["name"])},')
		lines.append(f'\t\t"options": {_one(case["options"])},')
		_rows(lines, "entries", case["entries"], "\t\t", False)
		lines.append('\t\t"expect": {')
		for key in ("C", "S", "W", "N_main", "N_checkpoints", "goal_count", "FF", "RC", "F", "T", "BP", "stages", "S_books",
		            "displaced"):
			if key in expect:
				lines.append(f'\t\t\t"{key}": {expect[key]},')
		for key in ("traps", "snacks"):
			lines.append(f'\t\t\t"{key}": {_one(expect[key])},')
		_rows(lines, "units", expect["units"], "\t\t\t", False)
		_rows(lines, "entries", expect["entries"], "\t\t\t", True)
		lines.append("\t\t}")
		lines.append("\t}" + ("," if c < len(built) - 1 else ""))
	lines.append("]")
	return "\n".join(lines) + "\n"


def main():
	text = render(build_cases())
	os.makedirs(os.path.dirname(OUT), exist_ok=True)
	with open(OUT, "w", encoding="utf-8", newline="\n") as handle:
		handle.write(text)
	print(f"wrote {OUT}")


if __name__ == "__main__":
	main()
