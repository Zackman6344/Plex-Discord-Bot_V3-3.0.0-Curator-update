// /apmedia unlink: drop a slot link (the bound player, or the owner for anyone's). A slot holding
// progress is asked about first: keep that progress 30 days, for a new link of the slot on the same
// seed by its player, or drop it. On slash the question's buttons answer it.
//
//   !apmedia unlink <slot>               asks first when the slot holds progress
//   !apmedia unlink <slot> [keep|drop]   the answer typed with it

const common = require('./common.js');

const ANSWERS = new Set(['keep', 'drop']);

/**
 * The slot and the answer in prefix text. A last word keep or drop is the answer only when the words
 * before it name a slot: a slot may be called `Zack keep`, and the owner's `BenPlex keep` read as one
 * name would name no slot. Empty words before it would pick the caller's only slot.
 */
function readPrefix(ctx, text) {
	if (common.namesSlot(ctx, text, { others: true })) return { slot: text, answer: null };
	const m = /^(.*?)\s+(\S+)$/.exec(text);
	const rest = m ? m[1] : '';
	const last = (m ? m[2] : text).toLowerCase();
	if (!ANSWERS.has(last)) return { slot: text, answer: null };
	if (!rest) return { slot: '', answer: last };
	if (common.namesSlot(ctx, rest, { others: true })) return { slot: rest, answer: last };
	return { slot: text, answer: null };
}

async function run(ctx) {
	const slash = common.isSlash(ctx);
	const text = slash ? String(common.opt(ctx, 'slot') ?? '').trim() : ctx.rest;
	const which = `Which slot? \`${ctx.p}apmedia unlink <slot>\`; \`/apmedia status\` lists yours.`;
	if (!text) return ctx.say(which);
	const { slot, answer } = slash ? { slot: text, answer: null } : readPrefix(ctx, text);
	if (!slot) return ctx.say(which);
	const r = common.slotFor(ctx, slot, { others: true });
	if (!r.ok) return ctx.say(r.message);
	if (answer) return ctx.say((await ctx.game.unlink(r.key, ctx.userId, { keep: answer === 'keep' })).message);
	// The owner asking about a friend's slot is told whose new link picks the kept progress up.
	const preview = await ctx.game.unlinkPreview(r.key, { by: ctx.userId });
	if (!preview.ok) return ctx.say(preview.message);
	if (!preview.held) return ctx.say((await ctx.game.unlink(r.key, ctx.userId)).message);
	if (slash) {
		const row = ctx.buttons.unlinkRow({ userId: ctx.userId, key: r.key, slotUser: preview.userId, boundAt: preview.boundAt });
		return ctx.say({ content: preview.message, components: [row] });
	}
	const typed = (word) => common.commandCode(`${ctx.p}apmedia unlink ${slot} ${word}`);
	return ctx.say(`${preview.message}\nType ${typed('keep')} or ${typed('drop')}.`);
}

module.exports = { names: ['unlink'], run };
