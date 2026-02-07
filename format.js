/**
 * format.js — Markdown→HTML conversion, safe message sending, chunking
 * Telegram-compatible HTML subset: <b>, <i>, <s>, <code>, <pre>, <a>, <blockquote>
 */

/**
 * Escape HTML special characters.
 */
function escapeHtml(text) {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * Strip all HTML tags from text (plain-text fallback).
 */
function stripHtmlTags(text) {
  return text.replace(/<[^>]*>/g, "");
}

/**
 * Convert LLM Markdown output to Telegram-compatible HTML.
 *
 * Handles: code blocks, inline code, bold, italic, strikethrough,
 * links, headings, blockquotes.
 */
function mdToTelegramHtml(text) {
  if (!text) return "";

  // 1. Extract fenced code blocks and protect them from further conversion
  const codeBlocks = [];
  let result = text.replace(/```(\w*)\n?([\s\S]*?)```/g, (_, lang, code) => {
    const idx = codeBlocks.length;
    const escaped = escapeHtml(code.replace(/\n$/, ""));
    codeBlocks.push(
      lang
        ? `<pre><code class="language-${escapeHtml(lang)}">${escaped}</code></pre>`
        : `<pre><code>${escaped}</code></pre>`
    );
    return `\x00CODEBLOCK_${idx}\x00`;
  });

  // 2. Escape HTML in the remaining text
  result = escapeHtml(result);

  // 3. Inline code (must come before bold/italic to avoid conflicts)
  result = result.replace(/`([^`\n]+)`/g, "<code>$1</code>");

  // 4. Bold: **text**
  result = result.replace(/\*\*(.+?)\*\*/g, "<b>$1</b>");

  // 5. Italic: *text* (but not inside bold tags)
  result = result.replace(/(?<!\w)\*(?!\*)(.+?)(?<!\*)\*(?!\w)/g, "<i>$1</i>");

  // 6. Strikethrough: ~~text~~
  result = result.replace(/~~(.+?)~~/g, "<s>$1</s>");

  // 7. Links: [text](url)
  result = result.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2">$1</a>');

  // 8. Headings: # text → bold
  result = result.replace(/^#{1,6}\s+(.+)$/gm, "<b>$1</b>");

  // 9. Blockquotes: > text
  result = result.replace(/^&gt;\s?(.+)$/gm, "<blockquote>$1</blockquote>");
  // Merge consecutive blockquote tags
  result = result.replace(/<\/blockquote>\n<blockquote>/g, "\n");

  // 10. Restore code blocks
  result = result.replace(/\x00CODEBLOCK_(\d+)\x00/g, (_, idx) => codeBlocks[parseInt(idx, 10)]);

  return result.trim();
}

/**
 * Split text into chunks that fit Telegram's message limit.
 * Tries paragraph boundaries first, then lines, then hard cut.
 */
function chunkMessage(text, maxLen = 4000) {
  if (text.length <= maxLen) return [text];

  const chunks = [];
  let remaining = text;

  while (remaining.length > maxLen) {
    let cutAt = -1;

    // Try paragraph boundary
    const paraIdx = remaining.lastIndexOf("\n\n", maxLen);
    if (paraIdx > maxLen * 0.3) {
      cutAt = paraIdx;
    } else {
      // Try line boundary
      const lineIdx = remaining.lastIndexOf("\n", maxLen);
      if (lineIdx > maxLen * 0.3) {
        cutAt = lineIdx;
      } else {
        // Hard cut
        cutAt = maxLen;
      }
    }

    chunks.push(remaining.slice(0, cutAt).trimEnd());
    remaining = remaining.slice(cutAt).trimStart();
  }

  if (remaining) chunks.push(remaining);
  return chunks;
}

/**
 * Send a message with HTML parse mode, falling back to plain text on parse error.
 */
async function safeSend(ctx, text, opts = {}) {
  try {
    return await ctx.reply(text, { parse_mode: "HTML", ...opts });
  } catch (err) {
    if (err.message?.includes("can't parse entities") || err.message?.includes("Bad Request")) {
      return await ctx.reply(stripHtmlTags(text), opts);
    }
    throw err;
  }
}

/**
 * Edit a message with HTML parse mode, falling back to plain text on parse error.
 */
async function safeEdit(ctx, chatId, msgId, text, opts = {}) {
  try {
    return await ctx.api.editMessageText(chatId, msgId, text, { parse_mode: "HTML", ...opts });
  } catch (err) {
    if (err.message?.includes("can't parse entities") || err.message?.includes("Bad Request")) {
      try {
        return await ctx.api.editMessageText(chatId, msgId, stripHtmlTags(text), opts);
      } catch {
        // Edit may fail if text is unchanged
      }
    }
    // Silently ignore "message is not modified" errors
    if (err.message?.includes("message is not modified")) return;
    throw err;
  }
}

module.exports = {
  escapeHtml,
  stripHtmlTags,
  mdToTelegramHtml,
  chunkMessage,
  safeSend,
  safeEdit,
};
