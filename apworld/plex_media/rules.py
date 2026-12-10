# apworld/plex_media/rules.py
# Access rules and the goal counter's arithmetic. No AP imports.
#
# Each rule is made by a call, so every location keeps its own unit and step; a lambda written in a
# loop would see only the loop's last values and still generate.
#
# The goal asks for goal_count unlocked entries. Adding those up on every evaluation costs a pass
# over every unit, and the spoiler playthrough evaluates the goal once per progression placement,
# so a counter is kept on the state instead: collecting the c-th copy of a unit opens
# prefix[c] - prefix[c - 1] more entries (nothing past the unit's last step). With Book Progress
# (world 0.4.1) an audiobook counts only once its finish is in logic, so a book unit's entries join
# the counter only while the state holds every Book Progress of the slot.

from .constants import BOOK_PROGRESS


def has(name, player, count=1):
	return lambda state: state.has(name, player, count)


def has_steps(needs, player):
	"""Every (name, count) of needs held: a unit at its step beside the Book Progress its stage needs."""
	needs = tuple((name, count) for name, count in needs)
	return lambda state: all(state.has(name, player, count) for name, count in needs)


def opened_by(steps, prefix, count):
	"""Entries the count-th copy of a unit opens (0 for a copy past its last step)."""
	if count < 1:
		return 0
	return prefix[min(count, steps)] - prefix[min(count - 1, steps)]


def counter_change(name, held, unit_info, book_units, progress, added):
	"""How far the goal counter moves when the state has just collected (added) or removed one item called
	name; held is the player's counts after it, unit_info unit name to (steps, prefix).

	A book unit's opened entries count only while every one of the slot's progress Book Progress is held:
	the copy that brings the count to progress adds every book unit's opened share at once, the removal that
	takes it below takes them out, and a copy past progress (one handed out by /send) moves nothing."""
	have = held.get(BOOK_PROGRESS, 0)
	if name == BOOK_PROGRESS:
		if not book_units or have != (progress if added else progress - 1):
			return 0
		share = sum(unit_info[unit][1][min(held.get(unit, 0), unit_info[unit][0])] for unit in book_units)
		return share if added else -share
	unit = unit_info.get(name)
	if unit is None or (name in book_units and have < progress):
		return 0
	count = held.get(name, 0)
	return opened_by(unit[0], unit[1], count) if added else -opened_by(unit[0], unit[1], count + 1)
