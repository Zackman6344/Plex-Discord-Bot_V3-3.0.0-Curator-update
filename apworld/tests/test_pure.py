# apworld/tests/test_pure.py
# Tests the apworld's AP-free modules: entries, plan, registry, naming, slotdata, datapackage, rules.
#
# These decide every id and name a Plex seed carries, so they are pinned here without the AP install:
# per-field validation, the text cut and the id and list-size caps, steps and prefix tables for both
# TV modes, checkpoint minutes at the 0.9 cut, starting copies, the Wild Ticket clamp, goal rounding,
# the union of two slots, name collisions, the plan's caps, slot_data naming no person, the list
# settings (list_*) as the Options Creator offers them and that they move no id, name or slot_data,
# world 0.3.0's items (fixed ids appended after every old one, the pool filling every location, the
# useful items' room and what excluded watches, tracks and finishes take of it, the trap split and
# its error, the snack deal, the item and trap options, the new slot_data keys and the reserved
# names), world 0.4.0's songs per unlock (a playlist's parts on one unit, opened in part order, its
# names, tags and slot_data key, the part too long for it, lists without it planning exactly as
# world 0.3.0 planned them, and the bot's songs-mode game fixture being the slot_data it writes), lists
# without wave 5's options planning exactly as world 0.4.0 did, excluded mains among them (wave 5's
# keys held to their off values and left out), world 0.4.1's audiobook series order (a book's series
# and number, the series key, a series' books on one unit in number order, its name, tag and
# starting copies, the counts it leaves alone, its slot_data) and its audiobooks in stages (each
# checkpoint's stage, the books' own starts, Book Progress's room before the useful items, what
# exclusions take and the starts given back at none, Book Progress in a seed's items only while a
# list holds one, the reserved names, slot_data's block and staged rows, the stage rule and the
# goal counter's book share), that constants.py and sanitize_text still mirror
# helpers/apMediaContracts.js, and that run.py loads and runs every test file that holds scenarios.
# The option classes themselves import AP, so test_generate.py's A0 and A1 check them against these
# tables.
#
# Harness: plain unittest, run by run.py or on its own with py -3.13 -O -s -S -B apworld/tests/test_pure.py.
# purelib loads the modules through a stub package, so __init__.py (and AP) never loads. Bare
# assert is never used: -O strips it. The JS mirror checks run node on helpers/apMediaContracts.js
# and skip when node is not on PATH.

import ast
import copy
import hashlib
import json
import os
import shutil
import subprocess
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import make_plan_cases  # noqa: E402
import purelib  # noqa: E402

P = purelib.load()
C = P.constants


def movie(rk, title, d=6000000, y=2000):
	return {"k": "movie", "id": f"rk:{rk}", "rk": rk, "t": title, "y": y, "d": d}


def episode(rk, sn, en, show="Show", sid="plex://show/s", srk=50, d=1500000):
	return {"k": "episode", "id": f"rk:{rk}", "rk": rk, "t": f"Episode {en}", "sh": show, "sid": sid, "srk": srk,
	        "sn": sn, "en": en, "d": d}


def album(rk, tracks, artist="Band", title="Record"):
	tr = [[rk * 100 + n, n, name, d, rk * 1000 + n] for n, (name, d) in enumerate(tracks, 1)]
	return {"k": "album", "id": f"plex://album/{rk}", "rk": rk, "ar": artist, "t": title, "y": 2001,
	        "d": sum(d for _n, d in tracks), "tr": tr}


def mix(pl, part, tracks):
	tr = [[pl * 100 + n, n, name, d, pl * 1000 + n, "Artist"] for n, (name, d) in enumerate(tracks, 1)]
	return {"k": "mix", "id": f"pl:{pl}:{part}", "pl": pl, "part": part, "t": f"Mix Part {part}",
	        "d": sum(d for _n, d in tracks), "tr": tr}


def book(work, parts, title="Novel", author="Author"):
	return {"k": "book", "id": f"book:{work}", "w": work, "t": title, "au": author, "d": sum(parts),
	        "pa": [[9000 + n, 9500 + n, d] for n, d in enumerate(parts, 1)]}


def plan_of(entries, **options):
	return P.plan.plan_slot(P.entries.parse_entries(entries), P.plan.plan_options(options))


def registry_of(*plans):
	return P.registry.Registry(list(enumerate(plans, 1)))


def open_entries(plan):
	"""Keys of the entries the starting copies open."""
	held = {unit.key: unit.start for unit in plan.units}
	return [pe.key for pe in plan.entries if held[pe.unit] >= pe.step]


GOOD = {
	"movie": movie(1, "Film"),
	"episode": episode(2, 1, 1),
	"album": album(3, [("Song", 200000)]),
	"mix": mix(4, 1, [("Song", 200000)]),
	"book": book("a/b", [3600000]),
}


def _set(field, value):
	return lambda entry: entry.__setitem__(field, value)


def _drop(field):
	return lambda entry: entry.pop(field)


def _track(position, value):
	return lambda entry: entry["tr"][0].__setitem__(position, value)


ID_CAP = P.entries.ID_MAX

BAD = [
	("movie", _set("k", "song"), "k must be one of"),
	("movie", _drop("id"), "id must be non-empty text"),
	("movie", _set("id", "   "), "id must be non-empty text"),
	("movie", _set("t", ""), "t is empty"),
	("movie", _set("t", chr(0x7f) + chr(0x2028) + " "), "t is empty"),
	("movie", _set("t", 12), "t must be text"),
	("movie", _set("d", -1), "d must be a whole number"),
	("movie", _set("d", True), "d must be a whole number"),
	("movie", _set("d", 1.5), "d must be a whole number"),
	("movie", _drop("rk"), "rk must be a whole number"),
	("movie", _set("rk", "12"), "rk must be a whole number"),
	("movie", _set("rk", 2 ** 53), "rk must be a whole number"),
	("movie", _set("y", "1999"), "y must be a whole number or null"),
	("movie", _set("g", ""), "g must be non-empty text"),
	("episode", _set("sh", " "), "sh is empty"),
	("episode", _set("sid", None), "sid must be non-empty text"),
	("episode", _set("srk", None), "srk must be a whole number"),
	("episode", _set("sn", -1), "sn must be a whole number"),
	("episode", _set("en", "5"), "en must be a whole number"),
	("album", _set("ar", ""), "ar is empty"),
	("album", _set("tr", []), "tr must hold at least 1 items"),
	("album", _set("tr", "tracks"), "tr must be a list"),
	("album", _set("tr", [[1, 1, "Song", 200000]]), "track 1 must be a list of 5 values"),
	("album", _track(0, "1"), "track 1 rating key must be a whole number"),
	("album", _track(1, "1"), "track 1 index must be a whole number or null"),
	("album", _track(2, " "), "track 1 title is empty"),
	("album", _track(3, None), "track 1 duration must be a whole number"),
	("album", _track(3, 29999), "has no track of 30 s or more"),
	("album", _track(4, "x"), "track 1 part id must be a whole number or null"),
	("album", _set("alt", [[5, []]]), "alt copy 1 tracks must hold 1 to 1 items"),
	("album", _set("alt", "x"), "alt must be a list"),
	("mix", _set("pl", None), "pl must be a whole number"),
	("mix", _set("part", 0), "part must be a whole number of at least 1"),
	("mix", _set("id", "pl:9:1"), "a mix's id must be pl:<pl>:<part>"),
	("mix", lambda e: e["tr"][0].__setitem__(5, ""), "track 1 artist is empty"),
	("mix", lambda e: e.__setitem__("tr", e["tr"] * 16), "tr must hold 1 to 15 items"),
	("book", _set("w", ""), "w must be non-empty text"),
	("book", _set("id", "book:x/y"), "a book's id must be book:<w>"),
	("book", _set("au", ""), "au is empty"),
	("book", _set("pa", []), "pa must hold at least 1 items"),
	("book", lambda e: e["pa"][0].__setitem__(2, -5), "part 1 duration must be a whole number"),
	("movie", _set("id", "x" * (ID_CAP + 1)), f"id must be at most {ID_CAP} characters, not {ID_CAP + 1}"),
	("episode", _set("sid", "s" * (ID_CAP + 1)), f"sid must be at most {ID_CAP} characters, not {ID_CAP + 1}"),
	("book", lambda e: e.update(id="book:" + "w" * ID_CAP, w="w" * ID_CAP),
	 f"id must be at most {ID_CAP} characters, not {ID_CAP + 5}"),
	# World 0.4.1's series fields (8.15).
	("book", _set("se", " "), "se is empty"),
	("book", _set("se", 5), "se must be text, not 5"),
	("book", lambda e: e.update(se="Saga", sq=True), "sq must be a number from 0 to 9999, not True"),
	("book", lambda e: e.update(se="Saga", sq="2"), "sq must be a number from 0 to 9999, not '2'"),
	("book", lambda e: e.update(se="Saga", sq=-1), "sq must be a number from 0 to 9999, not -1"),
	("book", lambda e: e.update(se="Saga", sq=10000), "sq must be a number from 0 to 9999, not 10000"),
	("book", lambda e: e.update(se="Saga", sq=9999.5), "sq must be a number from 0 to 9999, not 9999.5"),
	("book", lambda e: e.update(se="Saga", sq=float("inf")), "sq must be a number from 0 to 9999, not inf"),
	("book", lambda e: e.update(se="Saga", sq=float("nan")), "sq must be a number from 0 to 9999, not nan"),
	("book", _set("sq", 2), "sq needs se, the series it numbers"),
]


class ValidationTest(unittest.TestCase):
	def test_good_entries_parse(self):
		parsed = P.entries.parse_entries(list(GOOD.values()))
		self.assertEqual([e["k"] for e in parsed], list(C.KINDS))

	def test_each_bad_field_names_its_entry(self):
		for kind, mutate, fragment in BAD:
			entry = copy.deepcopy(GOOD[kind])
			mutate(entry)
			with self.subTest(kind=kind, fragment=fragment):
				with self.assertRaises(P.entries.EntryError) as caught:
					P.entries.parse_entries([GOOD["movie"] if kind != "movie" else movie(9, "Other"), entry])
				self.assertEqual(caught.exception.index, 1)
				self.assertTrue(str(caught.exception).startswith("entry 2: "), str(caught.exception))
				self.assertIn(fragment, str(caught.exception))

	def test_list_level_errors(self):
		for value, fragment in (([], "this YAML has no titles yet"), ("x", "entries must be a list"),
		                        ({}, "entries must be a list"),
		                        ([movie(n, "F") for n in range(C.MAX_ENTRIES + 1)], "at most 2000")):
			with self.subTest(fragment=fragment):
				with self.assertRaises(P.entries.EntryError) as caught:
					P.entries.parse_entries(value)
				self.assertIsNone(caught.exception.index)
				self.assertIn(fragment, str(caught.exception))
		with self.assertRaises(P.entries.EntryError) as caught:
			P.entries.parse_entries([movie(1, "A"), movie(2, "B"), movie(1, "A again")])
		self.assertEqual(caught.exception.index, 2)
		self.assertIn("repeats entry 1 (movie|rk:1)", str(caught.exception))

	def test_a_list_without_titles_says_to_let_the_bot_fill_it_in(self):
		# The Options Creator's YAML has no entries, and AP reads a missing option as its default, [].
		with self.assertRaises(P.entries.EntryError) as caught:
			P.entries.parse_entries([])
		self.assertIsNone(caught.exception.index)
		self.assertEqual(str(caught.exception), "this YAML has no titles yet. Attach it to /apmedia yaml in Discord, "
		                                        "and the bot picks them from the Plex library.")

	def test_specials_and_extra_fields_are_allowed(self):
		special = episode(5, 0, 1)
		special["extra"] = "ignored"
		track = album(6, [("Song", 200000)])
		track["tr"][0].append("a seventh value")
		parsed = P.entries.parse_entries([special, track])
		self.assertEqual(parsed[0]["sn"], 0)
		self.assertNotIn("extra", parsed[0])
		self.assertEqual(len(parsed[1]["tr"][0]), 5)

	def test_text_is_sanitised_and_ids_are_not(self):
		entry = movie(1, "  The" + chr(0x3000) + chr(0x3000) + "Matrix" + chr(0x2028))
		entry["id"] = "rk:1"
		parsed = P.entries.parse_entries([entry])[0]
		self.assertEqual(parsed["t"], "The Matrix")
		odd = book("odd  id", [3600000])
		self.assertEqual(P.entries.parse_entries([odd])[0]["w"], "odd  id")

	def test_long_text_is_cut_and_moves_no_name_or_id(self):
		cap = P.entries.TEXT_MAX

		def listing(words, letters):
			entries = [movie(1, words), episode(2, 1, 1, show=words),
			           album(3, [(words, 200000)], artist=letters, title=words), mix(4, 1, [(words, 200000)]),
			           book("a/b", [3600000], title=words, author=letters)]
			entries[3]["tr"][0][5] = letters
			return entries

		parsed = P.entries.parse_entries(listing("Word " * 400, "A" * 3000))
		# The cut lands on a space, which goes with it.
		cut = ("Word " * 200).rstrip(" ")
		self.assertEqual(len(cut), cap - 1)
		self.assertEqual([parsed[0]["t"], parsed[1]["sh"], parsed[2]["t"], parsed[2]["tr"][0][2], parsed[3]["tr"][0][2],
		                  parsed[4]["t"]], [cut] * 6)
		self.assertEqual([parsed[2]["ar"], parsed[3]["tr"][0][5], parsed[4]["au"]], ["A" * cap] * 3)
		whole = registry_of(P.plan.plan_slot(parsed, P.plan.plan_options({"timesanity_albums": 1})))
		short = registry_of(plan_of(listing("Word " * 30, "A" * 150), timesanity_albums=1))
		for table in ("unit_name", "location_name", "location_id"):
			self.assertEqual(getattr(whole, table), getattr(short, table), table)

	def test_ids_up_to_the_cap_parse_and_a_long_guid_is_kept(self):
		at_cap = [book("w" * (ID_CAP - len("book:")), [3600000]), episode(5, 1, 1, sid="s" * ID_CAP),
		          dict(movie(6, "Film"), g="com.plexapp.agents.lastfm://" + "%E6%9D%B1" * 400)]
		parsed = P.entries.parse_entries(at_cap)
		self.assertEqual([len(parsed[0]["id"]), len(parsed[1]["sid"])], [ID_CAP, ID_CAP])
		self.assertEqual(parsed[2]["g"], at_cap[2]["g"])

	def test_the_list_is_capped_by_its_size_in_slot_data(self):
		entries = [movie(n, "Film " + chr(0x6771) * 50) for n in range(1, 41)]
		# A YAML escape can put a lone surrogate in an id, and the size is still measured.
		entries[0]["id"] = "rk:" + chr(0xd800)
		parsed = P.entries.parse_entries(entries)
		sizes = [len(json.dumps(e, ensure_ascii=False, separators=(",", ":")).encode("utf-8", "surrogatepass"))
		         for e in parsed]
		saved = P.entries.LIST_BYTES_MAX
		try:
			P.entries.LIST_BYTES_MAX = sum(sizes)
			self.assertEqual(len(P.entries.parse_entries(entries)), 40)
			P.entries.LIST_BYTES_MAX = sum(sizes[:10])
			with self.assertRaises(P.entries.EntryError) as caught:
				P.entries.parse_entries(entries)
		finally:
			P.entries.LIST_BYTES_MAX = saved
		self.assertIsNone(caught.exception.index)
		self.assertEqual(str(caught.exception), f"the list comes to {sum(sizes[:11]):,} bytes by entry 11; at most "
		                                        f"{sum(sizes[:10]):,} fit in one slot, so split it across two slots")

	def test_a_list_at_the_builders_caps_is_far_under_the_size_cap(self):
		# helpers/apMediaYaml.js's caps: 200 random albums of up to 40 tracks and 50 picked ones of up to 100,
		# each with up to three twin copies, a playlist in 40 parts of 15, 50 random and 50 picked books (300
		# parts each here, a long recording), and 2,000 entries in all.
		entries = []
		for a in range(250):
			n, rk = (40 if a < 200 else 100), 10_000 + a
			tr = [[rk * 1000 + i, i, f"A Track Title Of Some Length {i:03}", 240000, rk * 1000 + 500 + i]
			      for i in range(1, n + 1)]
			alt = [[rk + 500_000 + c, [[rk * 1000 + 700 + i, rk * 1000 + 900 + i] for i in range(1, n + 1)]]
			       for c in range(3)]
			entries.append({"k": "album", "id": f"plex://album/{rk:024x}", "rk": rk, "g": f"plex://album/{rk:024x}",
			                "ar": "An Artist With A Long Name", "t": "An Album Title Of Ordinary Length (Deluxe)",
			                "y": 2001, "d": 240000 * n, "tr": tr, "alt": alt})
		for part in range(1, 41):
			entries.append(mix(777, part, [(f"Playlist Track {i:02}", 200000) for i in range(1, 16)]))
		for b in range(100):
			entries.append(book(f"some-author-name/a-book-title-of-ordinary-length-{b:03}", [1800000] * 300,
			                    title=f"A Book Title Of Ordinary Length {b}", author="Some Author Name"))
		entries += [dict(episode(50_000 + e, 1 + e // 25, 1 + e % 25, show="A Show With An Ordinary Name",
		                         sid=f"plex://show/{e // 100:024x}", srk=60_000 + e // 100),
		                 id=f"plex://episode/{e:024x}", g=f"plex://episode/{e:024x}")
		            for e in range(2000 - len(entries))]
		parsed = P.entries.parse_entries(entries)
		size = sum(len(json.dumps(e, ensure_ascii=False, separators=(",", ":")).encode("utf-8")) for e in parsed)
		self.assertEqual(len(parsed), C.MAX_ENTRIES)
		self.assertLess(size, P.entries.LIST_BYTES_MAX // 4, f"{size:,} bytes")

	def test_list_info(self):
		parse = P.entries.parse_list_info
		self.assertEqual(parse({}), {"builder": 1, "created_at": 0, "label": ""})
		self.assertEqual(parse({"builder": 1, "created_at": 1731200000, "label": " Zack's\tlist ", "account": 1,
		                        "discord": 1234}),
		                 {"builder": 1, "created_at": 1731200000, "label": "Zack's list"})
		self.assertEqual(parse({"created_at": "soon", "account": "me", "label": 5}),
		                 {"builder": 1, "created_at": 0, "label": ""})
		self.assertEqual(parse({"label": "L" * 1500})["label"], "L" * P.entries.TEXT_MAX)
		for builder, fragment in ((2, "install the newer plex_media.apworld"), (0, "at least 1"), ("1", "at least 1")):
			with self.subTest(builder=builder):
				with self.assertRaises(P.entries.EntryError) as caught:
					parse({"builder": builder})
				self.assertIn(fragment, str(caught.exception))


class PlanTest(unittest.TestCase):
	def test_episode_steps_and_prefix_for_each_k(self):
		eps = [episode(10 + n, 1 + (n > 4), n) for n in range(1, 8)]
		for per, steps, prefix in ((1, 7, [0, 1, 2, 3, 4, 5, 6, 7]), (2, 4, [0, 2, 4, 6, 7]), (3, 3, [0, 3, 6, 7]),
		                           (7, 1, [0, 7]), (12, 1, [0, 7])):
			with self.subTest(per=per):
				plan = plan_of(eps, episodes_per_unlock=per)
				unit = plan.units[0]
				self.assertEqual(unit.key, f"show-ep{per}|plex://show/s")
				self.assertEqual((unit.steps, unit.prefix), (steps, prefix))
				self.assertEqual([pe.step for pe in plan.entries], [-(-n // per) for n in range(1, 8)])

	def test_episodes_follow_season_and_number_not_yaml_order(self):
		eps = [episode(1, 2, 1), episode(2, 1, 2), episode(3, 0, 5), episode(4, 1, 1)]
		plan = plan_of(eps, episodes_per_unlock=1)
		self.assertEqual([pe.step for pe in plan.entries], [4, 3, 1, 2])

	def test_season_mode(self):
		eps = [episode(1, 3, 1), episode(2, 1, 1), episode(3, 1, 2), episode(4, 0, 1), episode(5, 3, 2)]
		plan = plan_of(eps, tv_unlock="season")
		unit = plan.units[0]
		self.assertEqual(unit.key, "show-season|plex://show/s")
		self.assertEqual((unit.steps, unit.prefix), (3, [0, 1, 3, 5]))
		self.assertEqual([pe.step for pe in plan.entries], [3, 2, 2, 1, 3])

	def test_checkpoint_minutes_and_the_cut(self):
		minutes = P.plan.checkpoint_minutes
		self.assertEqual(minutes(15, 102 * 60000), [15, 30, 45, 60, 75, 90])
		self.assertEqual(minutes(15, 1000000), [])
		self.assertEqual(minutes(15, 1000001), [15])
		self.assertEqual(minutes(10, 6000000), [10, 20, 30, 40, 50, 60, 70, 80])
		self.assertEqual(minutes(10, 6000001), [10, 20, 30, 40, 50, 60, 70, 80, 90])
		self.assertEqual(minutes(0, 6000000), [])
		self.assertEqual(minutes(15, 0), [])
		self.assertEqual(P.plan.checkpoint_count(1, 10 ** 15), (9 * 10 ** 15 - 1) // 600000)
		self.assertEqual(P.plan.CUT_NUMERATOR / P.plan.CUT_DENOMINATOR, C.CHECKPOINT_CUT)

	def test_album_and_mix_timelines(self):
		plan = plan_of([album(1, [("Intro", 20000), ("Song", 240000), ("Exactly", 30000)]),
		                mix(2, 1, [("A", 100000), ("B", 25000)])], timesanity_albums=2)
		first, second = plan.entries
		self.assertEqual(first.duration, 290000)
		self.assertEqual(first.main, [("album|plex://album/1|t2|song", 2), ("album|plex://album/1|t3|exactly", 3)])
		self.assertEqual(first.minutes, [2, 4])
		self.assertEqual(second.main, [("mix|pl:2:1|t1|a", 1)])
		self.assertEqual(second.minutes, [])

	def test_three_books_one_starting_unlock(self):
		plan = plan_of([book("a/1", [3600000]), book("a/2", [3600000]), book("a/3", [3600000])], starting_unlocks=1)
		self.assertEqual((plan.copies, plan.start), (3, 1))
		self.assertEqual(open_entries(plan), ["book|book:a/1"])
		self.assertEqual(open_entries(plan_of([book("a/1", [1]), book("a/2", [1]), book("a/3", [1])])),
		                 ["book|book:a/1", "book|book:a/2"])

	def test_one_show_of_24_episodes_opens_nine(self):
		plan = plan_of([episode(100 + n, 1 + (n > 12), n) for n in range(1, 25)], episodes_per_unlock=3,
		               starting_unlocks=3)
		self.assertEqual((plan.copies, plan.start, plan.units[0].start), (8, 3, 3))
		self.assertEqual(open_entries(plan), [f"episode|rk:{100 + n}" for n in range(1, 10)])

	def test_starting_copies_clamps(self):
		self.assertEqual(plan_of([movie(1, "Only")], starting_unlocks=50).start, 1)
		self.assertEqual(plan_of([movie(n, "F") for n in range(1, 5)], starting_unlocks=50).start, 3)
		self.assertEqual(plan_of([movie(n, "F") for n in range(1, 152)], starting_unlocks=1).start, 4)
		plan = plan_of([episode(n, 1, n, sid="a") for n in range(1, 6)]
		               + [episode(10 + n, 1, n, sid="b") for n in range(1, 6)] + [movie(1, "M")],
		               episodes_per_unlock=1, starting_unlocks=7)
		self.assertEqual([unit.start for unit in plan.units], [3, 3, 1])

	def test_wild_tickets_clamp(self):
		eps = [episode(n, 1, n) for n in range(1, 6)]
		self.assertEqual(plan_of(eps, episodes_per_unlock=1, wild_tickets=20).wild, 3)
		self.assertEqual(plan_of(eps, episodes_per_unlock=1, wild_tickets=0).wild, 0)
		self.assertEqual(plan_of([movie(1, "A"), movie(2, "B")], wild_tickets=20).wild, 1)
		for entries in ([movie(n, "F") for n in range(1, 30)], eps, [album(1, [("A", 100000)] * 3)]):
			plan = plan_of(entries, episodes_per_unlock=1, wild_tickets=20, starting_unlocks=1)
			self.assertGreaterEqual(plan.filler, plan.checkpoint_count)

	def test_goal_count(self):
		self.assertEqual(plan_of([movie(1, "A")], goal_percent=1).goal_count, 1)
		self.assertEqual(plan_of([movie(n, "F") for n in range(50)], goal_percent=80).goal_count, 40)
		self.assertEqual(plan_of([movie(n, "F") for n in range(3)], goal_percent=80).goal_count, 2)
		self.assertEqual(plan_of([movie(n, "F") for n in range(3)], goal_percent=100).goal_count, 3)

	def test_caps(self):
		with self.assertRaises(P.plan.PlanError) as caught:
			plan_of([book("a/b", [1200 * 3600000])], timesanity_books=1)
		self.assertIn("at most 60000 fit in one seed", str(caught.exception))
		self.assertEqual(plan_of([book("a/b", [200 * 3600000])], timesanity_books=1).checkpoint_count, 10799)
		with self.assertRaises(P.plan.PlanError):
			plan_of([book("a/b", [10 ** 15])], timesanity_books=1)
		saved = P.plan.MAX_COPIES
		P.plan.MAX_COPIES = 5
		try:
			with self.assertRaises(P.plan.PlanError) as caught:
				plan_of([movie(n, "F") for n in range(6)])
			self.assertEqual(str(caught.exception), "the list needs 6 unlock copies; at most 5 fit in one slot (fewer "
			                                        "episodes, a higher episodes_per_unlock, tv_unlock: season, or the "
			                                        "list built again at a higher songs_per_unlock would help)")
		finally:
			P.plan.MAX_COPIES = saved

	def test_plan_cases_file_matches(self):
		with open(make_plan_cases.OUT, encoding="utf-8") as handle:
			committed = json.load(handle)
		self.assertEqual(committed, make_plan_cases.build_cases(),
		                 "plan.py and plan_cases.json disagree: run make_plan_cases.py after a deliberate change")

	def test_make_plan_cases_writes_every_field_of_the_summary(self):
		# render() spells out the summary's keys, so one it leaves out would vanish from the file unseen.
		built = make_plan_cases.build_cases()
		self.assertEqual(json.loads(make_plan_cases.render(built)), built)


def songs(count, start=1):
	return [(f"Song {n}", f"Artist {n % 4}", 150000 + n * 1000) for n in range(start, start + count)]


def playlist(size, tracks, pl=40, title="Road Trip"):
	"""tracks cut as /apmedia yaml cuts them: parts of size, or of 15 while songs_per_unlock is off."""
	return make_plan_cases.parts_of(pl, title, tracks, size or C.MIX_TRACKS)


# What wave 5's releases add to a plan's summary and to slot_data, so far world 0.4.1's, at the values
# a list without their options gets.
WORLD5_SUMMARY = {"BP": 0, "stages": 0, "S_books": 0}
WORLD5_SLOT_DATA = {"book_series_order": False, "book_progress": None}


def strip_world5(summary, slot_data):
	"""summary and slot_data without wave 5's keys, each held first to its value for a list without wave 5's
	options, and no entry row with stages; an AssertionError names the first key that differs."""
	summary, slot_data = dict(summary), dict(slot_data)
	for where, table, values in (("summary", summary, WORLD5_SUMMARY), ("slot_data", slot_data, WORLD5_SLOT_DATA)):
		for key, value in values.items():
			if key not in table:
				raise AssertionError(f"{where} has no {key}")
			found = table.pop(key)
			# 0 == False in Python, so the type is held too.
			if found != value or type(found) is not type(value):
				raise AssertionError(f"{where} {key} is {found!r}, not {value!r}")
	staged = [row["key"] for row in summary["entries"] if "stages" in row]
	if staged:
		raise AssertionError(f"summary rows with stages: {staged}")
	return summary, slot_data


class SongsPerUnlockTest(unittest.TestCase):
	def test_a_playlist_opens_part_by_part_at_1_3_and_15_songs(self):
		for size, parts in ((1, 15), (3, 5), (15, 1)):
			with self.subTest(songs_per_unlock=size):
				plan = plan_of(playlist(size, songs(15)), songs_per_unlock=size)
				self.assertEqual([(u.key, u.kind, u.steps, u.prefix) for u in plan.units],
				                 [(f"mix-songs{size}|40", "mix", parts, list(range(parts + 1)))])
				self.assertEqual([pe.step for pe in plan.entries], list(range(1, parts + 1)))
				self.assertEqual([len(pe.entry["tr"]) for pe in plan.entries], [size] * parts)
				self.assertEqual((plan.copies, plan.main_count), (parts, 15))
		self.assertEqual(P.plan.unit_key(GOOD["mix"], False, 3, 3), "mix-songs3|4")
		self.assertEqual(P.plan.unit_key(GOOD["mix"], True, 3, 1), "mix-songs1|4")
		self.assertEqual(P.rules.opened_by(5, list(range(6)), 5), 1)

	def test_parts_open_in_part_order_whatever_the_yaml_order(self):
		parts = playlist(3, songs(15))
		plan = plan_of([parts[3], parts[0], parts[4], parts[2], parts[1], movie(1, "Film")], songs_per_unlock=3,
		               starting_unlocks=2)
		self.assertEqual([pe.step for pe in plan.entries], [4, 1, 5, 3, 2, 1])
		self.assertEqual([(u.key, u.start) for u in plan.units], [("mix-songs3|40", 1), ("movie|rk:1", 1)])
		self.assertEqual(open_entries(plan), ["mix|pl:40:1", "movie|rk:1"])

	def test_off_keeps_each_part_a_title_of_its_own_as_world_0_3_0_did(self):
		parts = playlist(0, songs(30))
		for options in ({}, {"songs_per_unlock": 0}):
			with self.subTest(options=options):
				plan = plan_of(parts, **options)
				self.assertEqual([(u.key, u.steps, u.prefix) for u in plan.units],
				                 [("mix|pl:40:1", 1, [0, 1]), ("mix|pl:40:2", 1, [0, 1])])
				self.assertEqual([pe.step for pe in plan.entries], [1, 1])
				self.assertEqual(registry_of(plan).unit_name, {"mix|pl:40:1": "Road Trip Part 1 (playlist)",
				                                               "mix|pl:40:2": "Road Trip Part 2 (playlist)"})
		together = plan_of(parts, songs_per_unlock=15)
		self.assertEqual([(u.key, u.steps) for u in together.units], [("mix-songs15|40", 2)])
		self.assertEqual(registry_of(together).unit_name, {"mix-songs15|40": "Road Trip: Next 15 Songs"})

	def test_a_part_longer_than_songs_per_unlock_stops_the_list(self):
		whole = playlist(0, songs(30))
		with self.assertRaises(P.plan.PlanError) as caught:
			plan_of([movie(1, "Film"), whole[1], whole[0]], songs_per_unlock=3)
		self.assertEqual(str(caught.exception), "entry 3 (Road Trip Part 1) holds 15 tracks, more than songs_per_unlock 3 "
		                                        "(the YAML attached to /apmedia yaml again, which cuts the playlist at 3, "
		                                        "or songs_per_unlock 0 would help)")
		# A part of exactly that many and a shorter last part are what the bot writes.
		plan = plan_of(playlist(3, songs(7)), songs_per_unlock=3)
		self.assertEqual([len(pe.entry["tr"]) for pe in plan.entries], [3, 3, 1])
		self.assertEqual(plan.units[0].steps, 3)

	def test_the_goal_and_the_pool_count_parts(self):
		# One 60-song playlist at the defaults: the parts are the titles, so the goal grows with them,
		# and the copies take the room the useful items and snacks had.
		sixty = songs(60)
		for size, parts, open_songs, wild, ff, rc, snacks in ((0, 4, 45, 2, 2, 1, 54), (3, 20, 9, 2, 2, 1, 38),
		                                                       (1, 60, 3, 2, 1, 0, 0)):
			with self.subTest(songs_per_unlock=size):
				plan = plan_of(playlist(size, sixty), songs_per_unlock=size)
				self.assertEqual((plan.copies, plan.start, plan.goal_count), (parts, 3, parts * 80 // 100))
				self.assertEqual(sum(len(pe.entry["tr"]) for pe in plan.entries if pe.key in open_entries(plan)),
				                 open_songs)
				self.assertEqual((plan.wild, plan.fast_forwards, plan.remote_controls, sum(plan.snacks.values())),
				                 (wild, ff, rc, snacks))
				self.assertEqual(sum(pool_of(plan).values()), plan.main_count + plan.checkpoint_count)

	def test_unit_names_and_tags(self):
		road, party = playlist(3, songs(5)), playlist(3, songs(2, 20), pl=41, title="Party")
		twin = playlist(3, songs(4, 30), pl=42)
		alone = make_plan_cases.mix(43, 1, "Mix Part 2", songs(2, 40))
		registry = registry_of(plan_of(road + party + twin + [alone], songs_per_unlock=3))
		self.assertEqual(registry.unit_name, {"mix-songs3|40": "Road Trip: Next 3 Songs", "mix-songs3|41": "Party: Next 3 Songs",
		                                      "mix-songs3|42": "Road Trip: Next 3 Songs [42]",
		                                      "mix-songs3|43": "Mix Part 2: Next 3 Songs"})
		self.assertEqual(registry.location_name["mix|pl:42:2|t1|song33"], "Road Trip Part 2 #01 Artist 1 - Song 33")
		one = registry_of(plan_of(playlist(1, songs(2)), songs_per_unlock=1))
		self.assertEqual(one.unit_name, {"mix-songs1|40": "Road Trip: Next Song"})
		# The name comes from the first part the YAML lists, whichever part that is.
		later = registry_of(plan_of(list(reversed(road)), songs_per_unlock=3))
		self.assertEqual(later.unit_name, {"mix-songs3|40": "Road Trip: Next 3 Songs"})
		# The bot adds " Part <k>" only to a playlist of several parts, so a title's own "Part 1" stays.
		summer = make_plan_cases.parts_of(44, "Summer Part 1", songs(2, 50), 3)
		summer_cut = make_plan_cases.parts_of(45, "Summer Part 1", songs(5, 60), 3)
		self.assertEqual([entry["t"] for entry in summer + summer_cut],
		                 ["Summer Part 1", "Summer Part 1 Part 1", "Summer Part 1 Part 2"])
		titled = registry_of(plan_of(summer + summer_cut, songs_per_unlock=3))
		self.assertEqual(titled.unit_name, {"mix-songs3|44": "Summer Part 1: Next 3 Songs",
		                                    "mix-songs3|45": "Summer Part 1: Next 3 Songs [45]"})

	def test_two_lists_with_one_playlist_at_two_sizes(self):
		thirty = songs(30)
		a = plan_of(playlist(3, thirty), songs_per_unlock=3, timesanity_albums=5)
		b = plan_of(playlist(0, thirty), timesanity_albums=5)
		registry = registry_of(a, b)
		self.assertEqual(registry.unit_keys, ["mix-songs3|40", "mix|pl:40:1", "mix|pl:40:2"])
		info = P.entries.parse_list_info({})
		data_a = P.slotdata.build_slot_data(a, registry, info, C.WORLD_VERSION, 0)
		data_b = P.slotdata.build_slot_data(b, registry, info, C.WORLD_VERSION, 0)
		# The first part's first 3 tracks and its 5-minute checkpoint are one location in both lists;
		# the second parts hold other songs, so their tracks are not.
		shared = {"mix|pl:40:1|t1|song1", "mix|pl:40:1|t3|song3", "mix|pl:40:1|@5"}
		ids_a = {i for e in data_a["entries"] for i in [t[-1] for t in e["tr"]] + [c[1] for c in e["cp"]]}
		ids_b = {i for e in data_b["entries"] for i in [t[-1] for t in e["tr"]] + [c[1] for c in e["cp"]]}
		self.assertTrue({registry.location_id[key] for key in shared} <= ids_a & ids_b)
		self.assertIn(registry.location_id["mix|pl:40:2|t1|song4"], ids_a - ids_b)
		self.assertIn(registry.location_id["mix|pl:40:2|t1|song16"], ids_b - ids_a)
		# Named from the list that comes first, as any shared location is.
		self.assertEqual(registry.location_name["mix|pl:40:1|@5"], "Road Trip Part 1 @ 5m")

	def test_slot_data_says_songs_per_unlock_and_each_parts_step(self):
		parts = playlist(3, songs(15))
		plan = plan_of([parts[2], movie(1, "Film"), *parts[:2], *parts[3:]], songs_per_unlock=3)
		registry = registry_of(plan)
		data = P.slotdata.build_slot_data(plan, registry, P.entries.parse_list_info({}), C.WORLD_VERSION, 0)
		keys = list(data)
		self.assertEqual((data["songs_per_unlock"], keys.index("songs_per_unlock")), (3, keys.index("episodes_per_unlock") + 1))
		unit = registry.unit_id["mix-songs3|40"]
		self.assertEqual([(e["id"], e["u"], e["s"]) for e in data["entries"] if e["k"] == "mix"],
		                 [("pl:40:3", unit, 3), ("pl:40:1", unit, 1), ("pl:40:2", unit, 2), ("pl:40:4", unit, 4),
		                  ("pl:40:5", unit, 5)])
		self.assertEqual(data["units"][0], {"id": unit, "name": "Road Trip: Next 3 Songs", "kind": "mix", "steps": 5,
		                                    "start": 2})
		off = P.slotdata.build_slot_data(plan_of(parts[:1]), registry_of(plan_of(parts[:1])), P.entries.parse_list_info({}),
		                                 C.WORLD_VERSION, 0)
		self.assertEqual(off["songs_per_unlock"], 0)

	def test_the_bots_songs_fixture_is_what_the_world_writes(self):
		# test/fixtures/apmedia/songsSlotData.js hands the bot's game tests scenario (b)'s list at 3 songs per
		# unlock, rebuilt from slot_data_mixed.json in JS; it has to be the slot_data this world writes for it.
		import test_generate

		plan = plan_of(test_generate.mixed_entries(), **dict(test_generate.MIXED_OPTIONS, songs_per_unlock=3))
		info = P.entries.parse_list_info({"builder": 1, "created_at": 1731200000, "label": "Mixed list", "account": 1,
		                                  "discord": "1234"})
		mine = _lists(P.slotdata.build_slot_data(plan, registry_of(plan), info, C.WORLD_VERSION,
		                                         test_generate.FIXED_GENERATED_AT))
		js = run_node("const { songsSlotData } = require('./test/fixtures/apmedia/songsSlotData.js');\n"
		              "process.stdout.write(JSON.stringify(songsSlotData()));\n")
		self.assertEqual([unit for unit in mine["units"] if unit["kind"] == "mix"],
		                 [{"id": C.unlock_id(5), "name": "Road Trip: Next 3 Songs", "kind": "mix", "steps": 2, "start": 0}])
		self.assertEqual(js, mine, "songsSlotData.js no longer matches the world: rerun run.py --update-golden if "
		                           "slot_data_mixed.json is behind, otherwise change the fixture to match")

	def test_lists_without_songs_per_unlock_plan_exactly_as_world_0_3_0_did(self):
		# world_0_3_0_plans.json was written by world 0.3.0's own modules (986cd74) before 0.4.0 changed
		# any of them: each seed's plans, names, ids, data package and slot_data, as sha256 digests.
		with open(os.path.join(purelib.HERE, "fixtures", "world_0_3_0_plans.json"), encoding="utf-8") as handle:
			frozen = json.load(handle)["seeds"]
		self.assertEqual(len(frozen), 5)
		info = P.entries.parse_list_info({"created_at": 1731200000, "label": "Frozen list"})
		for seed in frozen:
			with self.subTest(seed=seed["name"]):
				plans = [P.plan.plan_slot(P.entries.parse_entries(slot["entries"]), P.plan.plan_options(slot["options"]))
				         for slot in seed["slots"]]
				registry = P.registry.Registry(list(enumerate(plans, 1)))
				summaries, slot_data = [], []
				for plan in plans:
					data = P.slotdata.build_slot_data(plan, registry, info, "0.3.0", 1731300000)
					self.assertEqual(data.pop("songs_per_unlock"), 0, seed["name"])
					summary, data = strip_world5(P.plan.summary(plan), data)
					summaries.append(summary)
					slot_data.append(data)
				now = {"plans": summaries, "unit_id": registry.unit_id,
				       "location_name": registry.location_name, "location_id": registry.location_id,
				       "package": P.datapackage.build_package(registry), "slot_data": slot_data}
				self.assertEqual(registry.unit_name, seed["unit_name"])
				for part, digest in seed["sha256"].items():
					text = json.dumps(now[part], sort_keys=True, ensure_ascii=True, separators=(",", ":"))
					self.assertEqual(hashlib.sha256(text.encode("ascii")).hexdigest(), digest,
					                 f"{part} differs from world 0.3.0's")

	def test_lists_without_the_0_5_0_options_plan_exactly_as_world_0_4_0_did(self):
		# world_0_4_0_plans.json was written by world 0.4.0's own modules (8617ad8) before wave 5 changed
		# any of them (freeze_plans.py). A slot's exclude_locations deal its pool again once the registry
		# exists, as make_room_for_exclusions does in generation.
		with open(os.path.join(purelib.HERE, "fixtures", "world_0_4_0_plans.json"), encoding="utf-8") as handle:
			frozen = json.load(handle)["seeds"]
		self.assertEqual(len(frozen), 9)
		info = P.entries.parse_list_info({"created_at": 1731200000, "label": "Frozen list"})
		for seed in frozen:
			# The replay inside the subTest too, so a seed the world no longer plans lets the others report.
			with self.subTest(seed=seed["name"]):
				plans = [P.plan.plan_slot(P.entries.parse_entries(slot["entries"]), P.plan.plan_options(slot["options"]))
				         for slot in seed["slots"]]
				registry = P.registry.Registry(list(enumerate(plans, 1)))
				for plan, slot in zip(plans, seed["slots"]):
					excluded = set(slot.get("exclude_locations", ()))
					count = sum(1 for pe in plan.entries for key, _n in pe.main if registry.location_name[key] in excluded)
					if count:
						P.plan.exclude_main(plan, count)
				# stage_generate_early's second pass, after every slot's exclusions.
				registry.count_progress(list(enumerate(plans, 1)))
				stripped = [strip_world5(P.plan.summary(plan), P.slotdata.build_slot_data(plan, registry, info, "0.4.0",
				                                                                         1731300000))
				            for plan in plans]
				now = {"plans": [summary for summary, _data in stripped], "unit_id": registry.unit_id,
				       "location_name": registry.location_name, "location_id": registry.location_id,
				       "package": P.datapackage.build_package(registry), "slot_data": [data for _summary, data in stripped]}
				self.assertEqual(registry.unit_name, seed["unit_name"])
				for part, digest in seed["sha256"].items():
					text = json.dumps(now[part], sort_keys=True, ensure_ascii=True, separators=(",", ":"))
					self.assertEqual(hashlib.sha256(text.encode("ascii")).hexdigest(), digest,
					                 f"{part} differs from world 0.4.0's")


def series_book(work, number, title=None, author="Mara Holt", series="The Ember Saga", minutes=60):
	"""A book as /apmedia yaml writes one of a series: se and sq after au; number None for one without a number."""
	entry = {"k": "book", "id": f"book:{work}", "w": work, "t": title or f"Ember {number}", "au": author, "se": series}
	if number is not None:
		entry["sq"] = number
	entry.update(d=minutes * 60000, pa=[[9000, 9500, minutes * 60000]])
	return entry


EMBER = "book-series|mara holt\nthe ember saga"


class BookSeriesTest(unittest.TestCase):
	def test_se_and_sq_parse_a_null_number_reads_as_none_and_sc_is_left_out(self):
		parsed = P.entries.parse_entries([series_book("s/1", 1), series_book("s/2", 2.5),
		                                  dict(series_book("s/3", None, series=" The  Ember\tSaga "), sq=None),
		                                  dict(series_book("s/4", 4), sc=3), book("s/5", [60000])])
		self.assertEqual([(e.get("se"), e.get("sq", "none")) for e in parsed],
		                 [("The Ember Saga", 1), ("The Ember Saga", 2.5), ("The Ember Saga", "none"),
		                  ("The Ember Saga", 4), (None, "none")])
		self.assertEqual(list(parsed[0]), ["k", "id", "w", "t", "au", "se", "sq", "d", "pa"])
		self.assertNotIn("sc", parsed[3])
		self.assertEqual([P.entries.parse_entries([series_book("s/0", n)])[0]["sq"] for n in (0, 0.5, 9999)], [0, 0.5, 9999])

	def test_unit_key_joins_a_numbered_series_book_only_with_the_option_on(self):
		numbered, loose, alone = P.entries.parse_entries([series_book("s/1", 1), series_book("s/x", None),
		                                                  book("s/9", [60000])])
		self.assertEqual([P.plan.unit_key(e, False, 3, 0, True) for e in (numbered, loose, alone)],
		                 [EMBER, "book|book:s/x", "book|book:s/9"])
		self.assertEqual([P.plan.unit_key(e, False, 3, 0, False) for e in (numbered, loose, alone)],
		                 ["book|book:s/1", "book|book:s/x", "book|book:s/9"])
		self.assertEqual(P.plan.unit_key(numbered, True, 1, 3), "book|book:s/1")

	def test_the_series_key_is_the_catalogs_norm_of_author_and_series(self):
		key, norm = P.naming.series_key, P.naming.series_norm
		self.assertEqual({key("Mara Holt", name) for name in ("The Expanse", "the expanse", "The Expanse.", " THE  EXPANSE! ")},
		                 {"mara holt\nthe expanse"})
		self.assertEqual({key("Ann", name) for name in ("Ender's Saga", "Ender" + chr(0x2019) + "s Saga", "Enders Saga")},
		                 {"ann\nenders saga"})
		self.assertEqual([norm(chr(0x130) + "stanbul"), norm(chr(0x212A) + "ing"), norm("Saga " + chr(0x2018) + "One"
		                                                                                    + chr(0x2019))],
		                 ["i stanbul", "king", "saga one"])
		self.assertNotEqual(key("Ann", "Saga"), key("Bob", "Saga"))
		kana = chr(0x3042), chr(0x3044), chr(0x3046)
		self.assertNotEqual(key("Ann", kana[0]), key("Ann", kana[1]))
		self.assertEqual(key("Ann", kana[0]), "ann\n" + kana[0])
		# A | join would give author A|B with series C and author A with series B|C one key.
		self.assertNotEqual(key(kana[0] + "|" + kana[1], kana[2]), key(kana[0], kana[1] + "|" + kana[2]))

	def test_a_series_opens_in_number_order_whatever_the_list_order(self):
		listed = [series_book("s/3", 3), series_book("s/1", 1), series_book("s/2.5", 2.5), series_book("s/2", 2),
		          series_book("s/x", None), book("o/1", [60000])]
		plan = plan_of(listed, book_series_order=True)
		self.assertEqual([(u.key, u.kind, u.steps, u.prefix) for u in plan.units],
		                 [(EMBER, "book", 4, [0, 1, 2, 3, 4]), ("book|book:s/x", "book", 1, [0, 1]),
		                  ("book|book:o/1", "book", 1, [0, 1])])
		self.assertEqual([pe.step for pe in plan.entries], [4, 1, 3, 2, 1, 1])
		off = plan_of(listed)
		self.assertEqual([u.key for u in off.units], [f"book|book:{e['w']}" for e in listed])
		self.assertEqual([pe.step for pe in off.entries], [1] * 6)

	def test_a_tie_on_a_number_goes_to_the_earlier_title_by_code_point_then_the_earlier_entry(self):
		astral, replacement = chr(0x1F3AC) + " Cut", chr(0xFFFD) + " Cut"
		listed = [series_book("t/b", 2, title="B"), series_book("t/1", 1), series_book("t/a", 2, title="A"),
		          series_book("t/same2", 3, title="Same"), series_book("t/same1", 3, title="Same"),
		          series_book("t/astral", 4, title=astral), series_book("t/fffd", 4, title=replacement)]
		plan = plan_of(listed, book_series_order=True)
		self.assertEqual({pe.entry["w"]: pe.step for pe in plan.entries},
		                 {"t/1": 1, "t/a": 2, "t/b": 3, "t/same2": 4, "t/same1": 5, "t/fffd": 6, "t/astral": 7})

	def test_starting_copies_deal_one_per_series_each_pass(self):
		four = [series_book(f"s/{n}", n) for n in (1, 2, 3, 4)]
		plan = plan_of(four, book_series_order=True, starting_unlocks=3)
		self.assertEqual((plan.copies, plan.start, plan.units[0].start), (4, 3, 3))
		self.assertEqual(open_entries(plan), ["book|book:s/1", "book|book:s/2", "book|book:s/3"])
		three = [series_book(f"{s}/{n}", n, series=f"Saga {s}") for s in "abc" for n in (1, 2)]
		plan = plan_of(three, book_series_order=True, starting_unlocks=3)
		self.assertEqual([(u.steps, u.start) for u in plan.units], [(2, 1), (2, 1), (2, 1)])
		self.assertEqual(open_entries(plan), ["book|book:a/1", "book|book:b/1", "book|book:c/1"])

	def test_the_option_moves_no_count_only_units_and_steps(self):
		# With Book Progress off; with it on each series takes one start where its books took one each (8.16).
		counts = ("C", "S", "W", "FF", "RC", "F", "T", "traps", "snacks", "N_main", "N_checkpoints", "goal_count")
		for name, options, entries in make_plan_cases.cases():
			on = P.plan.summary(plan_of(entries, **{**options, "book_series_order": True, "book_progress": False}))
			off = P.plan.summary(plan_of(entries, **{**options, "book_series_order": False, "book_progress": False}))
			with self.subTest(case=name):
				self.assertEqual({key: on[key] for key in counts}, {key: off[key] for key in counts})
		staged = [plan_of(make_plan_cases.TWO_SERIES, book_progress=True, book_series_order=flag) for flag in (True, False)]
		self.assertEqual([(plan.book_starts, plan.start) for plan in staged], [(4, 4), (7, 7)])

	def test_a_series_unlock_is_named_for_its_series_in_books_and_tagged_by_its_first_listed_book(self):
		ember = [series_book("ember/ash-tide", 2), series_book("ember/kindling", 1)]
		first = [series_book("aaron/one", 1, author="Aaron Abbot")]
		registry = registry_of(plan_of(ember + first, book_series_order=True))
		aaron = "book-series|aaron abbot\nthe ember saga"
		self.assertEqual(registry.unit_name, {aaron: "The Ember Saga: Next Book",
		                                      EMBER: "The Ember Saga: Next Book [ember/ash-tide]"})
		self.assertEqual(sorted(registry.item_groups()["Books"]), sorted(registry.unit_name.values()))
		long = registry_of(plan_of([series_book("l/1", 1, series="S" * 150)], book_series_order=True))
		self.assertEqual(long.unit_name[f"book-series|mara holt\n{'s' * 150}"], "S" * 99 + P.naming.ELLIPSIS + ": Next Book")

	def test_two_lists_one_in_series_order_keep_separate_units_and_share_the_books_locations(self):
		listed = [series_book("s/1", 1), series_book("s/2", 2)]
		on, off = plan_of(listed, book_series_order=True), plan_of(listed)
		registry = registry_of(on, off)
		self.assertEqual(registry.unit_keys, [EMBER, "book|book:s/1", "book|book:s/2"])
		info = P.entries.parse_list_info({})
		data = [P.slotdata.build_slot_data(plan, registry, info, C.WORLD_VERSION, 0) for plan in (on, off)]
		self.assertEqual([[e["f"] for e in d["entries"]] for d in data],
		                 [[registry.location_id[f"book|book:s/{n}|f"] for n in (1, 2)]] * 2)
		self.assertEqual([[(e["u"], e["s"]) for e in d["entries"]] for d in data],
		                 [[(registry.unit_id[EMBER], 1), (registry.unit_id[EMBER], 2)],
		                  [(registry.unit_id["book|book:s/1"], 1), (registry.unit_id["book|book:s/2"], 1)]])

	def test_slot_data_says_the_option_and_gives_se_and_sq_to_a_series_units_books_alone(self):
		listed = [series_book("s/2", 2), series_book("s/1", 1), series_book("s/x", None), book("o/1", [60000])]
		info = P.entries.parse_list_info({})
		plan = plan_of(listed, book_series_order=True)
		data = P.slotdata.build_slot_data(plan, registry_of(plan), info, C.WORLD_VERSION, 0)
		keys = list(data)
		self.assertEqual((data["book_series_order"], keys.index("book_series_order")), (True, keys.index("songs_per_unlock") + 1))
		self.assertEqual([list(e) for e in data["entries"]][:2], [["k", "id", "w", "t", "au", "se", "sq", "d", "pa", "u", "s", "f",
		                                                           "cp"]] * 2)
		self.assertEqual([(e.get("se"), e.get("sq")) for e in data["entries"]],
		                 [("The Ember Saga", 2), ("The Ember Saga", 1), (None, None), (None, None)])
		plan = plan_of(listed)
		off = P.slotdata.build_slot_data(plan, registry_of(plan), info, C.WORLD_VERSION, 0)
		self.assertIs(off["book_series_order"], False)
		self.assertFalse(any("se" in e or "sq" in e for e in off["entries"]))


def audiobook(work, minutes, title=None):
	return book(work, [minutes * 60000], title=title or work.title(), author="Ann Lee")


# Audiobooks of 110, 160 and 878 minutes, alone: 3 copies, all started, and 3 finishes of room.
THREE_BOOKS = [audiobook("pride", 110), audiobook("hobbit", 160), audiobook("atlas", 878)]
# One album of 12 tracks of 30 s or more: one copy and 12 places, room for 9 Book Progress beside a few books.
ROOMY_ALBUM = album(70, [(f"Track {n}", 200000) for n in range(1, 13)])


class BookProgressTest(unittest.TestCase):
	def test_a_checkpoint_is_in_the_stage_its_time_reaches_one_on_a_seam_in_the_earlier(self):
		stage = P.plan.stage_of
		self.assertEqual([stage(m * 60000, 160 * 60000, 10) for m in (30, 60, 90, 120)], [2, 4, 6, 8])
		self.assertEqual([stage(m * 60000, 110 * 60000, 10) for m in (30, 60, 90)], [3, 6, 9])
		self.assertEqual([stage(m * 60000, 100 * 60000, 10) for m in (10, 20, 80)], [1, 2, 8])
		self.assertEqual([stage(1, 100 * 60000, 10), stage(600001, 100 * 60000, 10)], [1, 2])

	def test_a_list_with_room_stages_its_books_checkpoints_and_says_so_in_its_summary(self):
		plan = plan_of([audiobook("hobbit", 160), audiobook("pride", 110), ROOMY_ALBUM], book_progress=True)
		summary = P.plan.summary(plan)
		self.assertEqual({key: summary[key] for key in ("C", "S", "BP", "stages", "S_books", "W", "FF", "RC")},
		                 {"C": 3, "S": 3, "BP": 9, "stages": 10, "S_books": 2, "W": 2, "FF": 2, "RC": 1})
		self.assertEqual([row.get("stages") for row in summary["entries"]], [[2, 4, 6, 8], [3, 6, 9], None])
		self.assertEqual(list(summary)[10:13], ["BP", "stages", "S_books"])
		# A seam: the 100-minute book's minute 10 ends stage 1 exactly at 10 stages.
		seam = plan_of([audiobook("seam", 100), ROOMY_ALBUM], book_progress=True, timesanity_books=10)
		self.assertEqual((seam.stages, seam.entries[0].stages), (10, [1, 2, 3, 4, 5, 6, 7, 8]))

	def test_a_books_finish_is_in_the_last_stage_whatever_its_length(self):
		zero = plan_of([book("zero", [0])], book_progress=True)
		self.assertEqual((zero.progress, zero.stages), (1, 2))
		self.assertEqual(P.plan.location_stages(zero, zero.entries[0]), {"book|book:zero|f": 2})
		plan = plan_of([audiobook("pride", 110), ROOMY_ALBUM], book_progress=True)
		self.assertEqual(P.plan.location_stages(plan, plan.entries[0]),
		                 {"book|book:pride|f": 10, "book|book:pride|@30": 3, "book|book:pride|@60": 6,
		                  "book|book:pride|@90": 9})
		self.assertEqual(P.plan.location_stages(plan, plan.entries[1]), {})
		self.assertEqual(P.plan.location_stages(plan_of([audiobook("pride", 110)]), plan.entries[0]), {})

	def test_every_book_starts_with_a_copy_of_its_own_and_starting_unlocks_deal_the_rest(self):
		alone = plan_of(THREE_BOOKS, book_progress=True)
		self.assertEqual(([u.start for u in alone.units], alone.start, alone.book_starts), ([1, 1, 1], 3, 3))
		mixed = plan_of([movie(1, "One"), movie(2, "Two"), *THREE_BOOKS], book_progress=True, starting_unlocks=1)
		self.assertEqual(([u.start for u in mixed.units], mixed.start, mixed.book_starts), ([1, 0, 1, 1, 1], 4, 3))
		series = [series_book(f"s/{n}", n) for n in (1, 2, 3)] + [movie(1, "Film")]
		plan = plan_of(series, book_progress=True, book_series_order=True, starting_unlocks=2)
		self.assertEqual([(u.key, u.start) for u in plan.units], [(EMBER, 1), ("movie|rk:1", 1)])
		self.assertEqual(open_entries(plan), ["book|book:s/1", "movie|rk:1"])
		off = plan_of(series, book_series_order=True, starting_unlocks=2)
		self.assertEqual(([u.start for u in off.units], off.book_starts, off.progress, off.stages), ([1, 1], 0, 0, 0))

	def test_book_progress_takes_its_room_before_the_useful_items_and_is_capped_by_it(self):
		plan = plan_of(THREE_BOOKS, book_progress=True)
		self.assertEqual((plan.progress, plan.stages, plan.wild, plan.fast_forwards), (3, 4, 0, 0))
		plan = plan_of(THREE_BOOKS, book_progress=True, book_progress_stages=3)
		self.assertEqual((plan.progress, plan.stages, plan.wild, plan.fast_forwards, plan.remote_controls), (2, 3, 1, 0, 0))
		# The filler shrinks by the Book Progress, so every location still gets one item.
		self.assertEqual(sum(pool_of(plan).values()), plan.main_count + plan.checkpoint_count)
		self.assertEqual(plan.filler, plan.main_count + plan.checkpoint_count - 2 - 1)

	def test_exclusions_lower_book_progress_with_its_stages_and_at_none_the_books_give_back_their_starts(self):
		plan = plan_of(THREE_BOOKS, book_progress=True)
		self.assertEqual((plan.progress, plan.stages, plan.entries[0].stages), (3, 4, [2, 3, 4]))
		P.plan.exclude_main(plan, 1)
		self.assertEqual((plan.progress, plan.stages, plan.entries[0].stages), (2, 3, [1, 2, 3]))
		P.plan.exclude_main(plan, 3)
		self.assertEqual((plan.progress, plan.stages, plan.start, plan.book_starts, plan.entries[0].stages),
		                 (0, 0, 2, 0, []))
		self.assertEqual([u.start for u in plan.units], [1, 1, 0])
		self.assertNotIn("stages", P.plan.summary(plan)["entries"][0])
		# The drop's deal gives the series two starts where the books took one, and Book Progress stays at none.
		series = plan_of([series_book(f"s/{n}", n) for n in (1, 2, 3)], book_progress=True, book_series_order=True)
		self.assertEqual((series.progress, series.start), (1, 1))
		P.plan.exclude_main(series, 1)
		self.assertEqual((series.progress, series.start, series.wild, series.book_starts), (0, 2, 1, 0))

	def test_with_the_option_off_or_no_audiobook_nothing_changes(self):
		for name, options, entries in make_plan_cases.cases():
			if options.get("book_progress"):
				continue
			given = P.plan.summary(plan_of(entries, **options))
			with self.subTest(case=name):
				self.assertEqual(P.plan.summary(plan_of(entries, **{**options, "book_progress": False})), given)
				if not any(entry["k"] == "book" for entry in entries):
					self.assertEqual(P.plan.summary(plan_of(entries, **{**options, "book_progress": True})), given)

	def test_book_progress_is_in_the_package_everything_and_books_only_while_a_list_holds_one(self):
		staged = plan_of(THREE_BOOKS, book_progress=True)
		plain = plan_of([movie(1, "Film")])
		for plans, held in (((staged,), True), ((plain,), False), ((plain, staged), True)):
			registry = registry_of(*plans)
			package = P.datapackage.build_package(registry)
			groups = package["item_name_groups"]
			with self.subTest(plans=len(plans), held=held):
				self.assertEqual("Book Progress" in package["item_name_to_id"], held)
				self.assertEqual(["Book Progress" in groups[name] for name in ("Everything", "Books")], [held, held])
				self.assertEqual(registry.fixed, C.fixed_items(progress=held))
		self.assertEqual(P.datapackage.build_package(registry_of(staged))["item_name_to_id"]["Book Progress"],
		                 C.BASE_ID + 103)

	def test_a_list_whose_exclusions_take_its_book_progress_to_none_ships_none(self):
		# The registry is built before make_room_for_exclusions, so it counts the Book Progress again after them.
		plan = plan_of(THREE_BOOKS, book_progress=True)
		registry = registry_of(plan)
		self.assertTrue(registry.has_progress)
		P.plan.exclude_main(plan, 3)
		registry.count_progress([(1, plan)])
		self.assertFalse(registry.has_progress)
		self.assertNotIn("Book Progress", P.datapackage.build_package(registry)["item_name_to_id"])

	def test_slot_data_holds_the_block_and_each_book_checkpoints_stage(self):
		info = P.entries.parse_list_info({})
		plan = plan_of([audiobook("pride", 110), ROOMY_ALBUM, movie(1, "Film", d=40 * 60000)], book_progress=True)
		registry = registry_of(plan)
		data = P.slotdata.build_slot_data(plan, registry, info, C.WORLD_VERSION, 0)
		keys = list(data)
		self.assertEqual((data["book_progress"], keys.index("book_progress")),
		                 ({"stages": 10, "item": C.BASE_ID + 103}, keys.index("book_series_order") + 1))
		pride, _album, film = data["entries"]
		self.assertEqual(pride["cp"], [[30, registry.location_id["book|book:pride|@30"], 3],
		                               [60, registry.location_id["book|book:pride|@60"], 6],
		                               [90, registry.location_id["book|book:pride|@90"], 9]])
		self.assertEqual(film["cp"], [[15, registry.location_id["movie|rk:1|@15"]], [30, registry.location_id["movie|rk:1|@30"]]])
		self.assertEqual([u["start"] for u in data["units"]], [1, 1, 0])
		plan = plan_of([audiobook("pride", 110), ROOMY_ALBUM])
		off = P.slotdata.build_slot_data(plan, registry_of(plan), info, C.WORLD_VERSION, 0)
		self.assertIsNone(off["book_progress"])
		self.assertEqual([len(row) for row in off["entries"][0]["cp"]], [2, 2, 2])

	def test_the_stage_rule_and_the_goal_counter_wait_for_book_progress(self):
		class State:
			def __init__(self, **held):
				self.held = held

			def has(self, name, player, count=1):
				return player == 1 and self.held.get(name, 0) >= count

		rule = P.rules.has_steps([("Series", 2), ("Book Progress", 3)], 1)
		self.assertEqual([rule(State(Series=2, **{"Book Progress": 3})), rule(State(Series=1, **{"Book Progress": 3})),
		                  rule(State(Series=2, **{"Book Progress": 2}))], [True, False, False])
		info = {"Series": (3, [0, 1, 2, 3]), "Novel": (1, [0, 1]), "Film": (1, [0, 1])}
		books = {"Series", "Novel"}

		def change(name, added, **held):
			return P.rules.counter_change(name, held, info, books, 2, added)

		# A book's share waits for every Book Progress; the copy that brings the count to 2 adds them all.
		self.assertEqual([change("Novel", True, Novel=1), change("Film", True, Film=1),
		                  change("Book Progress", True, **{"Book Progress": 1, "Novel": 1, "Series": 2}),
		                  change("Book Progress", True, **{"Book Progress": 2, "Novel": 1, "Series": 2}),
		                  change("Book Progress", True, **{"Book Progress": 3, "Novel": 1, "Series": 2}),
		                  change("Series", True, **{"Book Progress": 2, "Series": 3})], [0, 1, 0, 3, 0, 1])
		self.assertEqual([change("Book Progress", False, **{"Book Progress": 1, "Novel": 1, "Series": 5}),
		                  change("Book Progress", False, **{"Book Progress": 2, "Novel": 1, "Series": 2}),
		                  change("Series", False, **{"Book Progress": 2, "Series": 2}),
		                  change("Series", False, **{"Book Progress": 1, "Series": 2}), change("Film", False)],
		                 [-4, 0, -1, 0, -1])
		self.assertEqual(P.rules.counter_change("Film", {"Film": 1}, info, set(), 0, True), 1)


# Every item that is not an unlock, with its id as an offset from BASE_ID. Popcorn and Wild Ticket
# keep the ids world 0.2.0 gave them; 0.3.0 appended the rest, and 0.4.1 Book Progress in a free id.
FIXED = [
	("Popcorn", 1), ("Wild Ticket", 2), ("Nachos", 3), ("Large Soda", 4), ("Candy Bar", 5), ("Hot Dog", 6),
	("Soft Pretzel", 7), ("Ice Cream Sandwich", 8), ("Fast Forward", 100), ("Remote Control", 101), ("Book Progress", 103),
	("Buffering", 200), ("Rights Expired", 201), ("Commercial Break", 202), ("Shuffle Mode", 203), ("Rewind", 204),
	("Intermission", 205), ("Slow Motion", 206),
]
# World 0.4.0's 17, which a seed none of whose lists holds a Book Progress still ships.
FIXED_0_4 = [row for row in FIXED if row[0] != "Book Progress"]
SNACK_NAMES = [name for name, _offset in FIXED[:1] + FIXED[2:8]]
TRAP_NAMES = [name for name, _offset in FIXED[11:]]
TRAP_KEYS = ["buffering", "rights_expired", "commercial_break", "shuffle_mode", "rewind", "intermission", "slow_motion"]
# The game options of world 0.2.0, in its order. 0.3.0 writes the item and trap options after them.
OPTIONS_0_2 = ["starting_unlocks", "goal_percent", "tv_unlock", "episodes_per_unlock", "locked_watches",
               "checkpoint_items", "timesanity_strict", "timesanity_movies", "timesanity_episodes", "timesanity_albums",
               "timesanity_books", "wild_tickets"]
WEIGHT = {"type": "range", "min": 0, "max": 10}
DESIGNED_ITEM_OPTIONS = {
	"snack_variety": {"type": "toggle", "default": True},
	"fast_forwards": {"type": "range", "min": 0, "max": 10, "default": 2},
	"remote_controls": {"type": "range", "min": 0, "max": 10, "default": 1},
	"snack_bar_trades": {"type": "range", "min": 0, "max": 10, "default": 3},
	"snack_bar_price": {"type": "range", "min": 5, "max": 50, "default": 10},
	"trap_percentage": {"type": "range", "min": 0, "max": 100, "default": 0},
	"buffering_weight": dict(WEIGHT, default=2),
	"rights_expired_weight": dict(WEIGHT, default=2),
	"commercial_break_weight": dict(WEIGHT, default=1),
	"shuffle_mode_weight": dict(WEIGHT, default=1),
	"rewind_weight": dict(WEIGHT, default=1),
	"intermission_weight": dict(WEIGHT, default=1),
	"slow_motion_weight": dict(WEIGHT, default=1),
}
# World 0.4.0 appended songs per unlock. Off by default, so a YAML without it plans as 0.3.0 did.
OPTIONS_0_4 = {"songs_per_unlock": {"type": "range", "min": 0, "max": 15, "default": 0}}
# Wave 5's releases append theirs in ship order, so far world 0.4.1's audiobook series order and audiobooks
# in stages. Off by default, so a YAML without them plans as 0.4.0 did.
OPTIONS_0_5 = {
	"book_series_order": {"type": "toggle", "default": False},
	"book_progress": {"type": "toggle", "default": False},
	"book_progress_stages": {"type": "range", "min": 2, "max": 20, "default": 10},
}
# 6 watches and 30 checkpoints; at the defaults 3 unlocks, 2 Wild Tickets and 1 Fast Forward leave 30 filler slots.
SIX_FILMS = make_plan_cases.SIX_FILMS
NO_TRAPS = make_plan_cases.NO_TRAPS


def pool_of(plan):
	"""The pool create_items makes from plan: unlock copies by unit key, every other item by name."""
	pool = {unit.key: unit.steps - unit.start for unit in plan.units}
	pool.update({"Book Progress": plan.progress, "Wild Ticket": plan.wild, "Fast Forward": plan.fast_forwards,
	             "Remote Control": plan.remote_controls})
	pool.update({C.TRAPS[key]["name"]: count for key, count in plan.traps.items()})
	pool.update(plan.snacks)
	return pool


class PoolTest(unittest.TestCase):
	def test_fixed_ids_are_appended_and_every_old_id_is_unchanged(self):
		table = C.static_item_table()
		items = list(table.items())
		fixed = [(name, C.BASE_ID + offset) for name, offset in FIXED]
		self.assertEqual(len(table), C.MAX_UNLOCKS + 18)
		self.assertEqual(items[:18], fixed)
		self.assertEqual(items[18:], [(f"Unlock {i}", C.BASE_ID + 1000 + i) for i in range(1, C.MAX_UNLOCKS + 1)])
		self.assertEqual(len(set(table.values())), len(table))
		self.assertEqual(list(C.fixed_items(progress=True).items()), fixed)
		self.assertEqual(list(C.fixed_items(progress=False).items()),
		                 [(name, C.BASE_ID + offset) for name, offset in FIXED_0_4])
		self.assertEqual((C.BOOK_PROGRESS, C.BOOK_PROGRESS_ID), ("Book Progress", C.BASE_ID + 103))
		self.assertTrue(all(C.BASE_ID < code < C.unlock_id(1) for _name, code in fixed))
		locations = list(C.static_location_table().items())
		self.assertEqual(len(locations), C.MAX_CHECKS)
		self.assertEqual([locations[0], locations[-1]], [("Check 1", C.BASE_ID + 1),
		                                                 (f"Check {C.MAX_CHECKS}", C.BASE_ID + C.MAX_CHECKS)])

	def test_snacks_useful_items_traps_and_their_groups(self):
		ids = {name: C.BASE_ID + offset for name, offset in FIXED}
		self.assertEqual(list(C.SNACKS.items()), [(name, ids[name]) for name in SNACK_NAMES])
		self.assertEqual(C.USEFUL, {"fast_forward": {"name": "Fast Forward", "id": ids["Fast Forward"]},
		                            "remote_control": {"name": "Remote Control", "id": ids["Remote Control"]}})
		self.assertEqual([(key, trap["name"], trap["id"]) for key, trap in C.TRAPS.items()],
		                 [(key, name, ids[name]) for key, name in zip(TRAP_KEYS, TRAP_NAMES)])
		self.assertEqual(C.ITEM_GROUPS, ("Movies", "Shows", "Albums", "Playlists", "Books", "Snacks", "Useful", "Traps",
		                                 "Everything"))
		self.assertEqual(C.FIXED_GROUPS, {"Snacks": SNACK_NAMES, "Traps": TRAP_NAMES,
		                                  "Useful": ["Wild Ticket", "Fast Forward", "Remote Control"]})

	def test_the_item_and_trap_options_are_the_designed_table(self):
		keys = list(C.OPTIONS)
		self.assertEqual(keys[:len(OPTIONS_0_2)], OPTIONS_0_2)
		self.assertEqual(keys[len(OPTIONS_0_2):], list(DESIGNED_ITEM_OPTIONS) + list(OPTIONS_0_4) + list(OPTIONS_0_5))
		self.assertEqual({key: C.OPTIONS[key] for key in DESIGNED_ITEM_OPTIONS}, DESIGNED_ITEM_OPTIONS)
		self.assertEqual({key: C.OPTIONS[key] for key in OPTIONS_0_4}, OPTIONS_0_4)
		self.assertEqual({key: C.OPTIONS[key] for key in OPTIONS_0_5}, OPTIONS_0_5)
		self.assertEqual(C.OPTIONS["songs_per_unlock"]["max"], C.MIX_TRACKS)
		self.assertEqual([key for key in keys if key.endswith("_weight")], [f"{key}_weight" for key in TRAP_KEYS])
		defaults = P.plan.plan_options({})
		self.assertEqual({key: defaults[key] for key in [*DESIGNED_ITEM_OPTIONS, *OPTIONS_0_5]},
		                 {key: spec["default"] for key, spec in {**DESIGNED_ITEM_OPTIONS, **OPTIONS_0_5}.items()})

	def test_the_pool_fills_every_location(self):
		variants = ({}, {"trap_percentage": 100}, {"trap_percentage": 37, "snack_variety": False},
		            {"wild_tickets": 20, "fast_forwards": 10, "remote_controls": 10, "trap_percentage": 50},
		            {"wild_tickets": 0, "fast_forwards": 0, "remote_controls": 0, "starting_unlocks": 50},
		            {"book_progress": True, "book_progress_stages": 20, "wild_tickets": 20, "starting_unlocks": 1},
		            {"book_progress": True, "book_series_order": True, "trap_percentage": 30})
		for name, options, entries in make_plan_cases.cases():
			for variant in variants:
				plan = plan_of(entries, **{**options, **variant})
				pool = pool_of(plan)
				with self.subTest(case=name, variant=variant):
					self.assertEqual(sum(pool.values()), plan.main_count + plan.checkpoint_count)
					self.assertTrue(all(count >= 0 for count in pool.values()), pool)
					self.assertEqual(sum(plan.traps.values()) + sum(plan.snacks.values()), plan.filler)
					# Every checkpoint, EXCLUDED under filler_only, still has a snack or a trap for it.
					self.assertGreaterEqual(plan.filler, plan.checkpoint_count)

	def test_useful_items_take_the_room_in_order_and_never_exceed_it(self):
		# 10 films with 5 opening: the 5 unlocks left in the pool leave room for 5 useful items.
		films = [movie(n, f"Film {n}") for n in range(1, 11)]
		for asked, given in (((2, 2, 1), (2, 2, 1)), ((1, 3, 10), (1, 3, 1)), ((20, 10, 10), (5, 0, 0)),
		                     ((0, 10, 10), (0, 5, 0)), ((0, 2, 10), (0, 2, 3)), ((0, 0, 0), (0, 0, 0))):
			plan = plan_of(films, starting_unlocks=5, wild_tickets=asked[0], fast_forwards=asked[1],
			               remote_controls=asked[2])
			self.assertEqual((plan.wild, plan.fast_forwards, plan.remote_controls), given, asked)
		for name, options, entries in make_plan_cases.cases():
			plan = plan_of(entries, **{**options, "wild_tickets": 20, "fast_forwards": 10, "remote_controls": 10})
			# Book Progress takes its room first (owner question 20).
			room = plan.main_count - (plan.copies - plan.start) - plan.progress
			with self.subTest(case=name):
				self.assertEqual(plan.wild + plan.fast_forwards + plan.remote_controls, min(40, room))
				self.assertEqual(plan.wild, min(20, room))

	def test_excluded_main_locations_take_room_from_the_useful_items_last_given_first(self):
		# 10 films with 5 opening leave a room of 5: 2 Wild Tickets, 2 Fast Forwards, 1 Remote Control.
		films = [movie(n, f"Film {n}") for n in range(1, 11)]
		for excluded, kept in ((0, (2, 2, 1)), (1, (2, 2, 0)), (2, (2, 1, 0)), (3, (2, 0, 0)), (4, (1, 0, 0)),
		                       (5, (0, 0, 0)), (7, (0, 0, 0))):
			plan = plan_of(films, starting_unlocks=5)
			before = plan.filler
			P.plan.exclude_main(plan, excluded)
			with self.subTest(excluded=excluded):
				self.assertEqual((plan.excluded, (plan.wild, plan.fast_forwards, plan.remote_controls)), (excluded, kept))
				self.assertEqual(plan.filler, before + 5 - sum(kept))
				self.assertEqual(sum(pool_of(plan).values()), plan.main_count + plan.checkpoint_count)
				if excluded <= 5:
					# Every checkpoint and every excluded watch is left a snack or a trap.
					self.assertGreaterEqual(plan.filler, plan.checkpoint_count + excluded)
		# Room the useful items leave over is taken first: nothing moves until it runs out.
		plan = plan_of(films, starting_unlocks=5, wild_tickets=1, fast_forwards=1, remote_controls=1)
		P.plan.exclude_main(plan, 2)
		self.assertEqual((plan.wild, plan.fast_forwards, plan.remote_controls), (1, 1, 1))
		# The filler it frees counts toward the traps: 30 to 33 filler at 40% is 12 to 13 traps.
		plan = plan_of(SIX_FILMS, trap_percentage=40)
		P.plan.exclude_main(plan, 3)
		self.assertEqual((plan.wild, plan.fast_forwards, plan.filler, sum(plan.traps.values()), sum(plan.snacks.values())),
		                 (0, 0, 33, 13, 20))
		self.assertEqual(list(plan.traps.values()), [3, 3, 2, 2, 1, 1, 1])
		# The planner's own pool is the one with nothing excluded.
		plan = plan_of(SIX_FILMS, trap_percentage=40)
		P.plan.exclude_main(plan, 0)
		self.assertEqual(P.plan.summary(plan), P.plan.summary(plan_of(SIX_FILMS, trap_percentage=40)))

	def test_an_exclusion_that_makes_a_trap_due_with_every_weight_at_0_stops_the_list(self):
		# 2 films without checkpoints: 1 unlock in the pool and 1 Wild Ticket, no filler, so no trap is due.
		films = [movie(1, "A"), movie(2, "B")]
		plan = plan_of(films, timesanity_movies=0, trap_percentage=100, **NO_TRAPS)
		self.assertEqual((plan.wild, plan.filler), (1, 0))
		with self.assertRaises(P.plan.PlanError) as caught:
			P.plan.exclude_main(plan, 1)
		self.assertEqual(str(caught.exception), "trap_percentage 100 makes 1 of the list's 1 filler items traps, but "
		                                        "every trap weight is 0 (a trap weight above 0, or trap_percentage 0, "
		                                        "would help)")

	def test_traps_are_split_by_largest_remainder_with_ties_in_table_order(self):
		split = P.plan.split_by_weight
		defaults = [2, 2, 1, 1, 1, 1, 1]
		self.assertEqual(split(9, defaults), [2, 2, 1, 1, 1, 1, 1])
		self.assertEqual(split(12, defaults), [3, 3, 2, 1, 1, 1, 1])
		self.assertEqual(split(1, defaults), [1, 0, 0, 0, 0, 0, 0])
		self.assertEqual(split(30, [1] * 7), [5, 5, 4, 4, 4, 4, 4])
		self.assertEqual(split(3, [1] * 7), [1, 1, 1, 0, 0, 0, 0])
		# A larger remainder beats an earlier place, and a weight of 0 never gains one.
		self.assertEqual(split(5, [0, 0, 0, 0, 0, 1, 1]), [0, 0, 0, 0, 0, 3, 2])
		self.assertEqual(split(5, [0, 3, 0, 0, 1, 0, 0]), [0, 4, 0, 0, 1, 0, 0])
		self.assertEqual(split(1, [0, 1, 1, 0, 0, 0, 0]), [0, 1, 0, 0, 0, 0, 0])
		self.assertEqual(split(0, [0] * 7), [0] * 7)
		for weights in (defaults, [0, 3, 0, 0, 1, 0, 0], [10, 0, 0, 0, 0, 0, 7], [1] * 7, [10] * 7):
			whole = sum(weights)
			for total in range(101):
				counts = split(total, weights)
				with self.subTest(weights=weights, total=total):
					self.assertEqual(sum(counts), total)
					for count, weight in zip(counts, weights):
						# Within one of the exact share, which leaves a weight of 0 none.
						self.assertLess(abs(count * whole - total * weight), whole)

	def test_a_plan_turns_its_trap_percentage_of_the_filler_into_traps(self):
		plan = plan_of(SIX_FILMS, trap_percentage=40)
		self.assertEqual((plan.wild, plan.fast_forwards, plan.remote_controls, plan.filler), (2, 1, 0, 30))
		self.assertEqual(list(plan.traps.items()), list(zip(TRAP_KEYS, [3, 3, 2, 1, 1, 1, 1])))
		for percentage, due in ((0, 0), (3, 0), (4, 1), (33, 9), (99, 29), (100, 30)):
			self.assertEqual(sum(plan_of(SIX_FILMS, trap_percentage=percentage).traps.values()), due, percentage)
		self.assertEqual(plan_of(SIX_FILMS).traps, dict.fromkeys(TRAP_KEYS, 0))
		summary = P.plan.summary(plan)
		self.assertEqual({key: summary[key] for key in ("W", "FF", "RC", "F", "T")},
		                 {"W": 2, "FF": 1, "RC": 0, "F": 30, "T": 12})
		self.assertEqual(summary["traps"], plan.traps)
		self.assertEqual(summary["snacks"], plan.snacks)

	def test_traps_due_with_every_weight_at_0_stop_the_list(self):
		# generate_early raises it as an OptionError that names the player, as it does the plan's caps.
		with self.assertRaises(P.plan.PlanError) as caught:
			plan_of(SIX_FILMS, trap_percentage=40, **NO_TRAPS)
		self.assertEqual(str(caught.exception), "trap_percentage 40 makes 12 of the list's 30 filler items traps, but "
		                                        "every trap weight is 0 (a trap weight above 0, or trap_percentage 0, "
		                                        "would help)")
		# While no trap is due the weights do not matter: no percentage, or one that rounds down to none.
		for percentage in (0, 3):
			plan = plan_of(SIX_FILMS, trap_percentage=percentage, **NO_TRAPS)
			self.assertEqual((sum(plan.traps.values()), sum(plan.snacks.values())), (0, 30), percentage)

	def test_snacks_are_dealt_round_robin_in_table_order(self):
		plan = plan_of(SIX_FILMS, trap_percentage=40)
		self.assertEqual(list(plan.snacks.items()), list(zip(SNACK_NAMES, [3, 3, 3, 3, 2, 2, 2])))
		off = plan_of(SIX_FILMS, trap_percentage=40, snack_variety=False)
		self.assertEqual(list(off.snacks.items()), list(zip(SNACK_NAMES, [18, 0, 0, 0, 0, 0, 0])))
		self.assertEqual(off.traps, plan.traps)
		for percentage in range(101):
			counts = list(plan_of(SIX_FILMS, trap_percentage=percentage).snacks.values())
			with self.subTest(percentage=percentage):
				self.assertEqual(sum(counts), 30 - 30 * percentage // 100)
				self.assertEqual(counts, sorted(counts, reverse=True))
				self.assertLessEqual(counts[0] - counts[-1], 1)

	def test_the_item_options_move_no_id_name_or_location(self):
		cases = {case[0]: case for case in make_plan_cases.cases()}
		_name, options, entries = cases["everything mixed"]
		changed = {"snack_variety": False, "fast_forwards": 0, "remote_controls": 10, "snack_bar_trades": 0,
		           "snack_bar_price": 50, "trap_percentage": 100, **{f"{key}_weight": 10 for key in TRAP_KEYS}}
		info = P.entries.parse_list_info({})
		built = []
		for given in (options, {**options, **changed}):
			plan = plan_of(entries, **given)
			registry = registry_of(plan)
			data = P.slotdata.build_slot_data(plan, registry, info, C.WORLD_VERSION, 1731300000)
			summary = P.plan.summary(plan)
			built.append({"units": registry.unit_name, "unit_ids": registry.unit_id,
			              "locations": registry.location_name, "location_ids": registry.location_id,
			              "package": P.datapackage.build_package(registry),
			              "slot_data": {key: value for key, value in data.items() if key not in ("snack_bar", "pool")},
			              "plan": {key: summary[key] for key in ("C", "S", "W", "N_main", "N_checkpoints", "goal_count",
			                                                     "units", "entries")}})
		for part in built[0]:
			with self.subTest(part=part):
				self.assertEqual(built[1][part], built[0][part])


class RegistryTest(unittest.TestCase):
	def test_two_slots_share_a_show(self):
		eps = {n: episode(200 + n, 1, n, d=25 * 60000) for n in range(1, 7)}
		a = plan_of([eps[n] for n in (1, 2, 3, 4)], timesanity_episodes=10)
		b = plan_of([eps[n] for n in (3, 4, 5, 6)], timesanity_episodes=15)
		registry = registry_of(a, b)
		self.assertEqual(registry.unit_keys, ["show-ep3|plex://show/s"])
		ep3 = [key for key in registry.location_keys if key.startswith("ep|rk:203|")]
		self.assertEqual(ep3, ["ep|rk:203|w", "ep|rk:203|@10", "ep|rk:203|@15", "ep|rk:203|@20"])
		ids = [registry.location_id[key] for key in ep3]
		self.assertEqual(ids, sorted(ids))
		self.assertEqual(len(registry.location_keys), 18)
		info = P.entries.parse_list_info({})
		data_a = P.slotdata.build_slot_data(a, registry, info, "0.1.0", 0)
		data_b = P.slotdata.build_slot_data(b, registry, info, "0.1.0", 0)
		self.assertEqual([m for m, _id in data_a["entries"][2]["cp"]], [10, 20])
		self.assertEqual([m for m, _id in data_b["entries"][0]["cp"]], [15])
		self.assertEqual(data_a["entries"][2]["w"], data_b["entries"][0]["w"])
		own_a = {i for e in data_a["entries"] for i in [e["w"]] + [c[1] for c in e["cp"]]}
		self.assertNotIn(registry.location_id["ep|rk:203|@15"], own_a)

	def test_album_track_lists_that_differ(self):
		a = plan_of([album(7, [("One", 200000), ("Two", 200000), ("Three", 200000)])])
		b = plan_of([album(7, [("One", 200000), ("Deux", 200000), ("Three", 200000)])])
		registry = registry_of(a, b)
		keys = [key for key in registry.location_keys if "|t" in key]
		self.assertEqual(keys, ["album|plex://album/7|t1|one", "album|plex://album/7|t2|deux",
		                        "album|plex://album/7|t2|two", "album|plex://album/7|t3|three"])
		self.assertEqual(registry.location_name["album|plex://album/7|t2|deux"], "Band - Record #02 Deux")
		self.assertEqual(registry.location_name["album|plex://album/7|t2|two"], "Band - Record #02 Two")
		data_b = P.slotdata.build_slot_data(b, registry, P.entries.parse_list_info({}), "0.1.0", 0)
		self.assertEqual(data_b["entries"][0]["tr"][1][5], registry.location_id["album|plex://album/7|t2|deux"])

	def test_ids_do_not_depend_on_player_order(self):
		a = plan_of([movie(1, "Shared"), movie(2, "Only A"), episode(5, 1, 1)])
		b = plan_of([movie(1, "Shared Renamed"), movie(3, "Only B"), episode(6, 1, 2)], timesanity_movies=10)
		first, second = registry_of(a, b), registry_of(b, a)
		self.assertEqual(first.unit_id, second.unit_id)
		self.assertEqual(first.location_id, second.location_id)
		self.assertEqual(first.unit_name["movie|rk:1"], "Shared (2000)")
		self.assertEqual(second.unit_name["movie|rk:1"], "Shared Renamed (2000)")

	def test_collisions_reserved_names_and_numeric_titles(self):
		roman = chr(0x216B)
		plan = plan_of([
			movie(1, "Halloween", y=2018), movie(2, "Halloween", y=2018), movie(3, "halloween", y=2018),
			movie(4, "1917", y=None), movie(5, "Popcorn", y=None), movie(6, "Movies", y=None),
			movie(7, "Unlock 5", y=None), movie(8, roman, y=None), movie(9, "Plex Media Goal", y=None),
			movie(10, "Wild ticket", y=None),
		])
		names = registry_of(plan).unit_name
		self.assertEqual(names["movie|rk:1"], "Halloween (2018)")
		self.assertEqual(names["movie|rk:2"], "Halloween (2018) [2]")
		self.assertEqual(names["movie|rk:3"], "halloween (2018) [3]")
		self.assertEqual(names["movie|rk:4"], "1917 (movie)")
		self.assertEqual(names["movie|rk:5"], "Popcorn [5]")
		self.assertEqual(names["movie|rk:6"], "Movies [6]")
		self.assertEqual(names["movie|rk:7"], "Unlock 5 [7]")
		self.assertEqual(names["movie|rk:8"], roman + " (movie)")
		self.assertEqual(names["movie|rk:9"], "Plex Media Goal [9]")
		self.assertEqual(names["movie|rk:10"], "Wild ticket [10]")
		folded = [name.casefold() for name in names.values()]
		self.assertEqual(len(folded), len(set(folded)))

	def test_a_yearless_title_named_like_a_fixed_item_or_group_takes_a_tag(self):
		titles = ["Rewind", "hot dog", "Fast Forward", "Traps", "Snacks", "Useful"]
		plan = plan_of([movie(n, title, y=None) for n, title in enumerate(titles, 1)] + [movie(9, "Rewind", y=1989)])
		registry = registry_of(plan)
		self.assertEqual([registry.unit_name[f"movie|rk:{n}"] for n in range(1, 7)],
		                 [f"{title} [{n}]" for n, title in enumerate(titles, 1)])
		self.assertEqual(registry.unit_name["movie|rk:9"], "Rewind (1989)")
		# The rename is display only: the same keys under other titles take the same ids.
		other = registry_of(plan_of([movie(n, f"Film {n}", y=None) for n in range(1, 7)] + [movie(9, "Film", y=1989)]))
		self.assertEqual(other.unit_id, registry.unit_id)
		self.assertEqual(other.location_id, registry.location_id)
		for name in [*C.fixed_items(progress=True), *C.ITEM_GROUPS]:
			self.assertIn(name.casefold(), P.registry.RESERVED, name)

	def test_world_0_4_1_reserves_book_progress_and_six_names_of_later_releases(self):
		# 8.1 (5)'s seven: a yearless movie named like one is renamed once, in 0.4.1, not again release by release.
		titles = ["Book Progress", "Film Reel", "Plex Media Unlocked Time", "Easter Eggs", "Reviews", "box sets",
		          "Listening"]
		registry = registry_of(plan_of([movie(n, title, y=None) for n, title in enumerate(titles, 1)]))
		self.assertEqual([registry.unit_name[f"movie|rk:{n}"] for n in range(1, 8)],
		                 [f"{title} [{n}]" for n, title in enumerate(titles, 1)])
		self.assertEqual([registry.location_name[f"movie|rk:{n}|w"] for n in (1, 2)], ["Watch Book Progress",
		                                                                            "Watch Film Reel"])

	def test_a_suffix_that_collides_again_keeps_growing(self):
		plan = plan_of([movie(1, "Twin", y=None), movie(2, "Twin [7]", y=None), movie(7, "Twin", y=None)])
		names = registry_of(plan).unit_name
		self.assertEqual(names, {"movie|rk:1": "Twin", "movie|rk:2": "Twin [7]", "movie|rk:7": "Twin [7] [7]"})

	def test_a_tag_taken_from_an_id_is_clean(self):
		# chr(1) sorts first and keeps the plain name, so the id that cleans away to nothing is chr(2).
		works = [chr(0x01), chr(0x02), "a/" + chr(0x07) + "c", "jane-austen/emma"]
		plan = plan_of([book(work, [3600000]) for work in works] + [mix(4, 1, [("Song", 200000)]),
		                                                           mix(5, 1, [("Song", 200000)])])
		registry = registry_of(plan)
		digest = hashlib.sha1(("book:" + chr(0x02)).encode("utf-8")).hexdigest()[:8]
		self.assertEqual([registry.unit_name[f"book|book:{work}"] for work in works],
		                 ["Novel by Author", f"Novel by Author [{digest}]", "Novel by Author [a/c]",
		                  "Novel by Author [jane-austen/emma]"])
		self.assertEqual([registry.location_name[f"book|book:{work}|f"] for work in works],
		                 ["Finish Novel", f"Finish Novel [{digest}]", "Finish Novel [a/c]",
		                  "Finish Novel [jane-austen/emma]"])
		self.assertEqual(registry.location_name[f"book|book:{works[2]}|@30"], "Novel @ 30m [a/c]")
		self.assertEqual(registry.unit_name["mix|pl:5:1"], "Mix Part 1 (playlist) [5:1]")
		for name in list(registry.unit_name.values()) + list(registry.location_name.values()):
			self.assertEqual(P.naming.sanitize_text(name), name)

	def test_location_names(self):
		long_title = "x" * 150
		plan = plan_of([movie(1, "Film", d=40 * 60000), episode(2, 1, 5), movie(3, long_title, y=None, d=0),
		                book("a/b", [3600000 * 2], title="Novel", author="Ann"),
		                mix(4, 2, [("Song", 130000)]), album(5, [("Song", 130000)])],
		               timesanity_movies=15, timesanity_books=90, timesanity_albums=1)
		registry = registry_of(plan)
		names = [registry.location_name[key] for key in registry.location_keys]
		clipped = "x" * 99 + P.naming.ELLIPSIS
		self.assertEqual(names, [
			"Band - Record #01 Song", "Band - Record @ 1m",
			"Finish Novel", "Novel @ 1h30m",
			"Watch Show S01E05", "Show S01E05 @ 10m", "Show S01E05 @ 20m",
			"Mix Part 2 #01 Artist - Song", "Mix Part 2 @ 1m",
			"Watch Film (2000)", "Film (2000) @ 15m", "Film (2000) @ 30m",
			f"Watch {clipped}",
		])
		self.assertEqual(registry.unit_name["show-ep3|plex://show/s"], "Show: Next 3 Episodes")
		self.assertEqual(registry.unit_name["book|book:a/b"], "Novel by Ann")
		self.assertEqual(registry.unit_name["mix|pl:4:2"], "Mix Part 2 (playlist)")
		self.assertEqual(registry.unit_name["album|plex://album/5"], "Band - Record")
		one = registry_of(plan_of([episode(2, 1, 5)], episodes_per_unlock=1)).unit_name
		season = registry_of(plan_of([episode(2, 1, 5)], tv_unlock="season")).unit_name
		self.assertEqual(list(one.values()), ["Show: Next Episode"])
		self.assertEqual(list(season.values()), ["Show: Next Season"])

	def test_static_names(self):
		registry = registry_of(plan_of([movie(1, "A"), movie(2, "B")]))
		self.assertEqual(registry.unit_for_static_name("Unlock 2"), "movie|rk:2")
		for name in ("Unlock 3", "Unlock 0", "Unlock 02", "unlock 1", "Unlock 1 ", "Check 1"):
			self.assertIsNone(registry.unit_for_static_name(name), name)
		self.assertEqual(registry.location_for_static_name("Check 1"), registry.location_keys[0])
		self.assertIsNone(registry.location_for_static_name(f"Check {len(registry.location_keys) + 1}"))

	def test_seed_caps(self):
		saved = P.registry.MAX_UNLOCKS, P.registry.MAX_CHECKS
		try:
			P.registry.MAX_UNLOCKS = 1
			with self.assertRaises(P.registry.RegistryError):
				registry_of(plan_of([movie(1, "A")]), plan_of([movie(2, "B")]))
			P.registry.MAX_UNLOCKS, P.registry.MAX_CHECKS = saved[0], 3
			with self.assertRaises(P.registry.RegistryError):
				registry_of(plan_of([movie(n, "F") for n in range(4)], timesanity_movies=0))
		finally:
			P.registry.MAX_UNLOCKS, P.registry.MAX_CHECKS = saved


def _plain(value, path="slot_data"):
	if isinstance(value, dict):
		for key, item in value.items():
			if not isinstance(key, str):
				raise AssertionError(f"{path} has a non-text key {key!r}")
			_plain(item, f"{path}.{key}")
	elif isinstance(value, list):
		for i, item in enumerate(value):
			_plain(item, f"{path}[{i}]")
	elif value is not None and type(value) not in (str, int, bool):
		raise AssertionError(f"{path} is a {type(value).__name__}")


class OutputTest(unittest.TestCase):
	def setUp(self):
		cases = {case[0]: case for case in make_plan_cases.cases()}
		_name, options, entries = cases["everything mixed"]
		self.plan = plan_of(entries, **options)
		self.registry = registry_of(self.plan)

	def test_slot_data_is_plain_json_with_every_id(self):
		info = P.entries.parse_list_info({"created_at": 5, "label": "L"})
		data = P.slotdata.build_slot_data(self.plan, self.registry, info, "0.1.0", 1731300000)
		_plain(data)
		self.assertEqual(list(data)[:9], ["schema", "game", "world_version", "builder", "generated_at", "created_at",
		                                  "label", "goal_percent", "goal_count"])
		self.assertEqual(data["timesanity"], {"movie": 15, "episode": 10, "album": 5, "book": 30})
		self.assertEqual(data["entry_count"], len(self.plan.entries))
		self.assertEqual([u["start"] for u in data["units"]], [u.start for u in self.plan.units])
		ids = set(self.registry.location_id.values())
		for entry in data["entries"]:
			used = [c[1] for c in entry["cp"]] + [entry[k] for k in ("w", "f") if isinstance(entry.get(k), int)]
			used += [t[-1] for t in entry.get("tr", []) if t[-1] is not None]
			self.assertTrue(set(used) <= ids, entry["id"])
			self.assertIn(entry["u"], set(self.registry.unit_id.values()))
		by_kind = {entry["k"]: entry for entry in data["entries"]}
		self.assertEqual(list(by_kind["movie"]), ["k", "id", "rk", "t", "y", "d", "u", "s", "w", "cp"])
		self.assertEqual(list(by_kind["episode"]), ["k", "id", "rk", "sh", "sid", "srk", "sn", "en", "t", "d", "u", "s",
		                                            "w", "cp"])
		self.assertEqual(list(by_kind["album"]), ["k", "id", "rk", "g", "ar", "t", "y", "d", "tr", "alt", "u", "s",
		                                          "cp"])
		self.assertEqual(list(by_kind["mix"]), ["k", "id", "pl", "part", "t", "d", "tr", "u", "s", "cp"])
		self.assertEqual(list(by_kind["book"]), ["k", "id", "w", "t", "au", "d", "pa", "u", "s", "f", "cp"])
		self.assertIsNone(by_kind["album"]["tr"][0][5])
		self.assertEqual(by_kind["album"]["d"], 440000)

	def test_slot_data_names_no_person(self):
		# The room hands slot_data to any client joined as the slot, and archipelago.gg serves it to anyone.
		info = P.entries.parse_list_info({"label": "L", "account": 7, "discord": "123456789012345678"})
		data = P.slotdata.build_slot_data(self.plan, self.registry, info, "0.1.0", 1731300000)
		self.assertNotIn("account", data)
		self.assertNotIn("discord", data)
		self.assertNotIn("123456789012345678", json.dumps(data))

	def test_data_package(self):
		package = P.datapackage.build_package(self.registry)
		self.assertEqual(list(package), ["item_name_groups", "item_name_to_id", "location_name_groups",
		                                 "location_name_to_id"])
		items, locations = package["item_name_to_id"], package["location_name_to_id"]
		self.assertEqual(list(items.items())[:17], [(name, C.BASE_ID + offset) for name, offset in FIXED_0_4])
		self.assertEqual(len(items), 17 + len(self.registry.unit_keys))
		self.assertEqual(len(set(items.values())), len(items))
		self.assertEqual(len(set(locations.values())), len(locations))
		for groups, expected in ((package["item_name_groups"], C.ITEM_GROUPS),
		                         (package["location_name_groups"], C.LOCATION_GROUPS)):
			self.assertEqual(list(groups), sorted(expected))
			for members in groups.values():
				self.assertEqual(members, sorted(members))
		self.assertEqual(package["item_name_groups"]["Everything"], sorted(items))
		self.assertEqual(package["location_name_groups"]["Everywhere"], sorted(locations))
		self.assertEqual(package["item_name_groups"]["Shows"], ["Show H: Next 2 Episodes"])
		self.assertEqual(package["item_name_groups"]["Snacks"], sorted(SNACK_NAMES))
		self.assertEqual(package["item_name_groups"]["Useful"], ["Fast Forward", "Remote Control", "Wild Ticket"])
		self.assertEqual(package["item_name_groups"]["Traps"], sorted(TRAP_NAMES))

	def test_slot_data_carries_the_item_ids_and_the_snack_bar(self):
		info = P.entries.parse_list_info({})
		data = P.slotdata.build_slot_data(self.plan, self.registry, info, C.WORLD_VERSION, 1731300000)
		ids = {name: C.BASE_ID + offset for name, offset in FIXED}
		self.assertEqual(data["items"], {
			"popcorn": ids["Popcorn"],
			"wild_ticket": ids["Wild Ticket"],
			"snacks": {name: ids[name] for name in SNACK_NAMES},
			"useful": {"fast_forward": ids["Fast Forward"], "remote_control": ids["Remote Control"]},
			"traps": {key: ids[name] for key, name in zip(TRAP_KEYS, TRAP_NAMES)},
		})
		self.assertEqual(list(data["items"]["snacks"]), SNACK_NAMES)
		self.assertEqual(list(data["items"]["traps"]), TRAP_KEYS)
		self.assertEqual(data["snack_bar"], {"trades": 3, "price": 10})
		self.assertEqual(data["pool"], {"snacks": 20, "traps": dict.fromkeys(TRAP_KEYS, 0), "fast_forwards": 2,
		                                "remote_controls": 1, "wild_tickets": 2})
		self.assertEqual(list(data["pool"]["traps"]), TRAP_KEYS)
		cases = {case[0]: case for case in make_plan_cases.cases()}
		_name, options, entries = cases["everything mixed"]
		plan = plan_of(entries, **options, snack_bar_trades=0, snack_bar_price=50)
		other = P.slotdata.build_slot_data(plan, registry_of(plan), info, C.WORLD_VERSION, 1731300000)
		self.assertEqual((other["snack_bar"], other["items"]), ({"trades": 0, "price": 50}, data["items"]))
		# pool says what the slot holds after its exclusions: 4 of them take the Remote Control and a Fast
		# Forward from a room of 7, and the 22 filler at 25% make 5 traps.
		plan = plan_of(entries, **options, trap_percentage=25)
		P.plan.exclude_main(plan, 4)
		pool = P.slotdata.build_slot_data(plan, registry_of(plan), info, C.WORLD_VERSION, 1731300000)["pool"]
		self.assertEqual(pool, {"snacks": 17, "traps": dict(zip(TRAP_KEYS, [1, 1, 1, 1, 1, 0, 0])), "fast_forwards": 1,
		                        "remote_controls": 0, "wild_tickets": 2})

	def test_goal_counter_arithmetic(self):
		opened = P.rules.opened_by
		self.assertEqual([opened(3, [0, 3, 6, 7], c) for c in range(0, 6)], [0, 3, 3, 1, 0, 0])
		self.assertEqual([opened(1, [0, 1], c) for c in range(0, 3)], [0, 1, 0])


COUNT = {"type": "named_range", "special": {"preset": -1}, "default": "preset"}
TEXT = {"type": "text", "default": ""}
# The list settings as designed, in the order the bot writes them.
DESIGNED_LIST_OPTIONS = {
	"list_preset": {"type": "choice", "values": ["movies", "tv", "music", "books", "mixed", "none"], "default": "movies"},
	"list_movies": dict(COUNT, min=0, max=200),
	"list_shows": dict(COUNT, min=0, max=50),
	"list_albums": dict(COUNT, min=0, max=200),
	"list_books": dict(COUNT, min=0, max=50),
	"list_titles": TEXT,
	"list_playlist": TEXT,
	"list_collection": TEXT,
	"list_genre": TEXT,
	"list_years": TEXT,
	"list_unwatched": {"type": "toggle", "default": True},
	"list_max_episodes": {"type": "range", "min": 1, "max": 500, "default": 24},
	"list_label": TEXT,
	# World 0.4.1's (8.15), appended in ship order.
	"list_books_per_series": {"type": "range", "min": 1, "max": 50, "default": 3},
}
# The types AP 0.6.8's Options Creator gives a widget (OptionsCreator.create_option); test_generate.py's
# A1 runs its dispatch on the real classes.
CREATOR_TYPES = ("named_range", "range", "toggle", "choice", "text")
# One value of every list setting, none of them its default.
LIST_SETTINGS = {"list_preset": "none", "list_movies": 7, "list_shows": 2, "list_albums": 0, "list_books": 1,
                 "list_titles": "Alien; show: Lost S1-2", "list_playlist": "Road Trip", "list_collection": "Pixar",
                 "list_genre": "Horror", "list_years": "1990-1999", "list_unwatched": False, "list_max_episodes": 6,
                 "list_label": "Mixed Fan's list", "list_books_per_series": 7}


class ListSettingsTest(unittest.TestCase):
	def test_the_list_settings_are_the_designed_table(self):
		self.assertEqual(C.LIST_OPTIONS, DESIGNED_LIST_OPTIONS)
		self.assertEqual(list(C.LIST_OPTIONS), list(DESIGNED_LIST_OPTIONS))
		self.assertFalse(set(C.LIST_OPTIONS) & set(C.OPTIONS))
		self.assertEqual(C.LIST_OPTIONS["list_preset"]["values"], list(C.PRESETS) + ["none"])
		self.assertEqual(set(LIST_SETTINGS), set(C.LIST_OPTIONS))
		for key, spec in {**C.OPTIONS, **C.LIST_OPTIONS}.items():
			with self.subTest(option=key):
				self.assertIn(spec["type"], CREATOR_TYPES)
				for name, number in spec.get("special", {}).items():
					# A slider or a typed count can never mean preset by accident.
					self.assertFalse(spec["min"] <= number <= spec["max"], name)

	def test_list_settings_move_no_id_name_or_slot_data(self):
		cases = {case[0]: case for case in make_plan_cases.cases()}
		_name, options, entries = cases["everything mixed"]
		info = P.entries.parse_list_info({"created_at": 5, "label": "L"})
		built = []
		# The world hands the plan only OPTIONS (options.option_values); this holds even if the list
		# settings reached it.
		for given in (options, {**options, **LIST_SETTINGS}):
			plan = plan_of(entries, **given)
			registry = registry_of(plan)
			data = P.slotdata.build_slot_data(plan, registry, info, C.WORLD_VERSION, 1731300000)
			built.append({"plan": P.plan.summary(plan), "units": registry.unit_name, "unit_ids": registry.unit_id,
			              "locations": registry.location_name, "location_ids": registry.location_id,
			              "package": P.datapackage.build_package(registry), "slot_data": data})
		for part in built[0]:
			with self.subTest(part=part):
				self.assertEqual(built[1][part], built[0][part])
		self.assertNotIn("list_", json.dumps(list(built[1]["slot_data"])))
		self.assertNotIn(LIST_SETTINGS["list_label"], json.dumps(built[1]["slot_data"], ensure_ascii=False))


def run_node(script):
	node = shutil.which("node")
	if node is None:
		raise unittest.SkipTest("node is not on PATH")
	proc = subprocess.run([node, "-"], input=script, capture_output=True, text=True, encoding="utf-8",
	                      cwd=purelib.REPO, timeout=120)
	if proc.returncode:
		raise AssertionError(f"node failed: {proc.stderr}")
	return json.loads(proc.stdout)


def _lists(value):
	return json.loads(json.dumps(value))


SAMPLES = [
	None, "", "plain", "  lead and trail  ", "tab\tnew\nline\r\nend", "\x00\x01nul\x1f\x7fdel\x80\x9f",
	"\x1c\x1d\x1e\x1fseparators", "a" + chr(0x85) + "b", "a" + chr(0x2028) + "b" + chr(0x2029) + "c",
	chr(0xfeff) + "bom", chr(0xfffe) + chr(0xffff) + "x", "nb" + chr(0xa0) + chr(0xa0) + "sp",
	"".join(chr(c) for c in (0x1680, 0x2000, 0x2005, 0x200a, 0x202f, 0x205f, 0x3000)) + "wide",
	"zero" + chr(0x200b) + "width", chr(0xd800) + "lone", "end" + chr(0xdfff), "film " + chr(0x1f3ac),
	"Am" + chr(0xe9) + "lie", " " + chr(0xa0) + " ", "x  " + chr(0x3000) + " y", "\v\f",
]


# (author, series): spellings of one series, the apostrophes, U+0130 and U+212A, names only in kana, one
# series name under two authors, the two kana pairs a | join would give one key, and text not yet cleaned.
SERIES_SAMPLES = [
	["Mara Holt", "The Expanse"], ["Mara Holt", "the expanse"], ["Mara Holt", "The Expanse."],
	["Ann", "Ender's Saga"], ["Ann", "Ender" + chr(0x2019) + "s Saga"], ["Ann", chr(0x2018) + "Quoted" + chr(0x2019)],
	["Ann", chr(0x130) + "stanbul Nights"], [chr(0x212A) + "ate Kay", "Saga"], ["Ann", chr(0x3042) + chr(0x3044)],
	["Ann", chr(0x3046)], ["Ann", "Saga"], ["Bob", "Saga"], [chr(0x3042) + "|" + chr(0x3044), chr(0x3046)],
	[chr(0x3042), chr(0x3044) + "|" + chr(0x3046)], ["  Mara" + chr(9) + "Holt ", "The" + chr(1) + "Expanse"],
	[" " + chr(0x3042) + " ", "x"], ["", ""],
]
# (at ms, duration ms, stages) for the twin's stageOf: seams, a millisecond either side, and durations past
# 2^53 / 20, where at * stages + duration - 1 in doubles rounds (each still a safe integer, so JSON carries it).
STAGE_SAMPLES = [
	[600000, 6000000, 10], [599999, 6000000, 10], [600001, 6000000, 10], [1800000, 9600000, 10], [1, 6000000, 10],
	[5940000, 6600000, 2], [450000000000000, 10 ** 15, 20], [500000000000000, 10 ** 15, 20],
	[2 ** 52 + 1, 2 ** 53 - 1, 20], [123456789012345, 987654321098765, 19],
]


class MirrorTest(unittest.TestCase):
	def test_constants_and_sanitiser_match_the_js_contracts(self):
		payload = json.dumps(json.dumps(SAMPLES))
		units = [episode(1, 1, 1), movie(2, "M"), album(3, [("S", 60000)]), mix(4, 2, [("S", 60000)]),
		         series_book("m/1", 1), series_book("m/x", None), book("m/9", [60000])]
		pairs = json.dumps(json.dumps(SERIES_SAMPLES))
		js = run_node(
			"const c = require('./helpers/apMediaContracts.js');\n"
			f"const samples = JSON.parse({payload});\n"
			f"const units = JSON.parse({json.dumps(json.dumps(units))});\n"
			f"const pairs = JSON.parse({pairs});\n"
			"const out = {GAME: c.GAME, APWORLD_NAME: c.APWORLD_NAME, WORLD_VERSION: c.WORLD_VERSION,\n"
			"  MIN_AP_VERSION: c.MIN_AP_VERSION, BUILDER_VERSION: c.BUILDER_VERSION, SLOT_DATA_SCHEMA: c.SLOT_DATA_SCHEMA,\n"
			"  BASE_ID: c.BASE_ID, UNLOCK_OFFSET: c.UNLOCK_OFFSET, MAX_UNLOCKS: c.MAX_UNLOCKS, MAX_CHECKS: c.MAX_CHECKS,\n"
			"  IDS: c.IDS, NAMES: c.NAMES, ITEM_GROUPS: c.ITEM_GROUPS, LOCATION_GROUPS: c.LOCATION_GROUPS,\n"
			"  SNACKS: c.SNACKS ? Object.entries(c.SNACKS) : null,\n"
			"  TRAPS: c.TRAPS ? Object.entries(c.TRAPS).map(([key, trap]) => [key, trap.name, trap.id]) : null,\n"
			"  KINDS: c.KINDS, TIMER_KIND: c.TIMER_KIND, LIMITS: c.LIMITS, OPTIONS: c.OPTIONS,\n"
			"  LIST_OPTIONS: c.LIST_OPTIONS === undefined ? null : c.LIST_OPTIONS, PRESETS: c.PRESETS,\n"
			"  ids: [c.unlockId(1), c.unlockId(20000), c.checkId(1), c.checkId(60000), c.unlockName(7), c.checkName(9)],\n"
			"  sanitized: samples.map(c.sanitizeText),\n"
			"  units: units.map((e) => [c.entryKey(e), c.unitKey(e), c.unitKey(e, {tvUnlock: 'season'}),\n"
			"    c.unitKey(e, {episodesPerUnlock: 5}), c.unitKey(e, {songsPerUnlock: 3}), c.unitKey(e, {songsPerUnlock: 1}),\n"
			"    c.unitKey(e, {tvUnlock: 'season', songsPerUnlock: 0}), c.unitKey(e, {bookSeriesOrder: true})]),\n"
			"  series_norms: pairs.map(([author, series]) => [c.seriesNorm(author), c.seriesNorm(series)]),\n"
			"  series_keys: pairs.map(([author, series]) => c.seriesKey(author, series)),\n"
			f"  stages: JSON.parse({json.dumps(json.dumps(STAGE_SAMPLES))}).map(([at, d, n]) =>\n"
			"    require('./helpers/apMediaPlan.js').stageOf(at, d, n))};\n"
			"process.stdout.write(JSON.stringify(out));\n"
		)
		mine = {
			"GAME": C.GAME, "APWORLD_NAME": C.APWORLD_NAME, "WORLD_VERSION": C.WORLD_VERSION,
			"MIN_AP_VERSION": C.MIN_AP_VERSION, "BUILDER_VERSION": C.BUILDER_VERSION,
			"SLOT_DATA_SCHEMA": C.SLOT_DATA_SCHEMA, "BASE_ID": C.BASE_ID, "UNLOCK_OFFSET": C.UNLOCK_OFFSET,
			"MAX_UNLOCKS": C.MAX_UNLOCKS, "MAX_CHECKS": C.MAX_CHECKS,
			"IDS": {"popcorn": C.POPCORN_ID, "wildTicket": C.WILD_TICKET_ID, "fastForward": C.FAST_FORWARD_ID,
			        "remoteControl": C.REMOTE_CONTROL_ID, "bookProgress": C.BOOK_PROGRESS_ID},
			"NAMES": {"popcorn": C.POPCORN, "wildTicket": C.WILD_TICKET, "fastForward": C.FAST_FORWARD,
			          "remoteControl": C.REMOTE_CONTROL, "bookProgress": C.BOOK_PROGRESS, "victory": C.VICTORY,
			          "goalLocation": C.GOAL_LOCATION, "counter": C.COUNTER},
			# In order: the pool deals snacks in this order, and a tie in the trap split goes to the earlier trap.
			"SNACKS": list(C.SNACKS.items()),
			"TRAPS": [[key, trap["name"], trap["id"]] for key, trap in C.TRAPS.items()],
			"ITEM_GROUPS": C.ITEM_GROUPS, "LOCATION_GROUPS": C.LOCATION_GROUPS, "KINDS": C.KINDS,
			"TIMER_KIND": C.TIMER_KIND,
			"LIMITS": {"maxEntries": C.MAX_ENTRIES, "maxCopies": C.MAX_COPIES, "maxLocations": C.MAX_LOCATIONS,
			           "minTrackMs": C.MIN_TRACK_MS, "checkpointCut": C.CHECKPOINT_CUT,
			           "copiesPerStart": C.COPIES_PER_START, "mixTracks": C.MIX_TRACKS,
			           "slotNameMax": C.SLOT_NAME_MAX, "titleMax": C.TITLE_MAX, "warnCopies": C.WARN_COPIES,
			           "warnLocations": C.WARN_LOCATIONS, "warnHoursToGoal": C.WARN_HOURS_TO_GOAL,
			           "seriesNumberMax": C.SERIES_NUMBER_MAX},
			"OPTIONS": C.OPTIONS,
			"LIST_OPTIONS": C.LIST_OPTIONS,
			"PRESETS": C.PRESETS,
			"ids": [C.unlock_id(1), C.unlock_id(20000), C.check_id(1), C.check_id(60000), C.unlock_name(7),
			        C.check_name(9)],
			"sanitized": [P.naming.sanitize_text(sample) for sample in SAMPLES],
			"units": [[P.entries.entry_key(e), P.plan.unit_key(e, False, 3), P.plan.unit_key(e, True, 3),
			           P.plan.unit_key(e, False, 5), P.plan.unit_key(e, False, 3, 3), P.plan.unit_key(e, False, 3, 1),
			           P.plan.unit_key(e, True, 3, 0), P.plan.unit_key(e, False, 3, 0, True)] for e in units],
			"series_norms": [[P.naming.series_norm(author), P.naming.series_norm(series)] for author, series in SERIES_SAMPLES],
			"series_keys": [P.naming.series_key(author, series) for author, series in SERIES_SAMPLES],
			"stages": [P.plan.stage_of(at, duration, stages) for at, duration, stages in STAGE_SAMPLES],
		}
		mine = _lists(mine)
		for key in mine:
			with self.subTest(key=key):
				self.assertEqual(js[key], mine[key])

	def test_list_counts_follow_the_bots_ranges_and_default_preset(self):
		js = run_node("const c = require('./helpers/apMediaContracts.js');\n"
		              "process.stdout.write(JSON.stringify({ranges: c.COUNT_RANGES, preset: c.DEFAULT_PRESET}));\n")
		for kind in ("movies", "shows", "albums", "books"):
			spec = C.LIST_OPTIONS[f"list_{kind}"]
			with self.subTest(kind=kind):
				self.assertEqual({"min": spec["min"], "max": spec["max"]}, js["ranges"][kind])
		for key, bot in (("list_max_episodes", "maxEpisodes"), ("list_books_per_series", "booksPerSeries")):
			spec = C.LIST_OPTIONS[key]
			with self.subTest(setting=key):
				self.assertEqual({"min": spec["min"], "max": spec["max"], "default": spec["default"]}, js["ranges"].get(bot))
		self.assertEqual(C.LIST_OPTIONS["list_preset"]["default"], js["preset"])

	def test_the_manifest_carries_the_world_version(self):
		# fill_slot_data falls back to WORLD_VERSION when AP reads no version from the manifest.
		with open(os.path.join(purelib.SRC, "archipelago.json"), encoding="utf-8") as handle:
			self.assertEqual(json.load(handle)["world_version"], C.WORLD_VERSION)

	def test_sanitiser_is_idempotent(self):
		for sample in SAMPLES:
			once = P.naming.sanitize_text(sample)
			self.assertEqual(P.naming.sanitize_text(once), once)


def parse_source(path):
	with open(path, encoding="utf-8") as handle:
		return ast.parse(handle.read(), path)


class RunnerTest(unittest.TestCase):
	def test_run_py_runs_every_file_that_holds_scenarios(self):
		# run.py runs only the modules it loads and loops over, so a file it leaves out is skipped
		# with nothing failing to show it.
		tests = os.path.dirname(os.path.abspath(__file__))
		holding = set()
		for name in sorted(os.listdir(tests)):
			if not (name.startswith("test_") and name.endswith(".py")) or name == "test_pure.py":
				continue
			tree = parse_source(os.path.join(tests, name))
			if any(isinstance(node, ast.ClassDef) and any(ast.unparse(base) in ("unittest.TestCase", "TestCase")
			                                               for base in node.bases) for node in tree.body):
				holding.add(name)
		self.assertGreaterEqual(holding, {"test_generate.py", "test_e2e.py", "test_creator.py"})
		runner = parse_source(os.path.join(tests, "run.py"))
		loaded = {}
		for node in ast.walk(runner):
			if (isinstance(node, ast.Assign) and isinstance(node.value, ast.Call)
			        and ast.unparse(node.value.func) == "load"):
				loaded[ast.unparse(node.targets[0])] = node.value.args[1].value
		self.assertEqual(sorted(loaded.values()), sorted(holding))
		picked = next(node.value for node in ast.walk(runner)
		              if isinstance(node, ast.Assign) and ast.unparse(node.targets[0]) == "picked")
		looped = next(node.iter for node in ast.walk(picked) if isinstance(node, ast.comprehension))
		self.assertEqual(sorted(ast.unparse(element) for element in looped.elts), sorted(loaded))


if __name__ == "__main__":
	unittest.main(verbosity=2)
