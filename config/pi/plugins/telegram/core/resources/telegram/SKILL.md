---
name: telegram
description: "Use when interacting with a user through Telegram, or when sending messages, files, and notifications via Telegram Bot API. Triggers on Telegram channel context, 'send to TG', 'notify via bot'. Do NOT use for bot development (webhooks, inline keyboards, handling updates)."
---

# Telegram

## Context

You are interacting with a user through Telegram.
Replies must be sent via the `telegram` tool.

- Be conversational and concise — Telegram messages are read on mobile
- Default to direct messages. Use quote only when context is ambiguous (consecutive messages, long gaps, multiple topics).
- Message length limit: 4096 characters. Summarize long outputs; when the full content is needed, split it or send it as a file.

## Calling the Bot API

Call `telegram` with a Bot API `method` and its `params`. It sends to the current chat: omit `chat_id`.

## Formatting pitfalls

- **Newlines**: use real newlines. Literal `\n` renders as plain text.
- **Markdown mode**: `*bold*` not `**bold**`, `_italic_` not `*italic*`. No tables — use code blocks.
- **HTML mode** (`parse_mode: HTML`): `<b>`, `<i>`, `<code>`, `<pre>`, `<a href="">`. Safer for complex formatting.

## Send text

```json
{"method": "sendMessage", "params": {"text": "Your message here", "parse_mode": "Markdown", "link_preview_options": {"is_disabled": true}}}
```

Check the result for `"ok": true` before treating the message as delivered. If Markdown parsing fails, resend without `parse_mode`.

### With reply / quote

```json
{"method": "sendMessage", "params": {"text": "Your message here", "parse_mode": "Markdown", "link_preview_options": {"is_disabled": true}, "reply_parameters": {"message_id": 42}}}
```

Use the `message_id` from the current request.

## Send files

Put local paths in `files`, keyed by the field name, or by the name an `attach://` reference uses. Document (up to 50 MB), then photo (compressed, up to 10 MB):

```json
{"method": "sendDocument", "params": {"caption": "Latest report"}, "files": {"document": "report.pdf"}}
{"method": "sendPhoto", "params": {"caption": "Chart"}, "files": {"photo": "chart.png"}}
```

Other upload endpoints: `sendVideo`, `sendAudio`, `sendVoice`, `sendAnimation`. Same `files` pattern.

## Download and process attachments

Select `file_id` from an `<attachment>` of the current request, or from one inside `<reply-to>` when processing quoted media.
Call `getFile`; the tool downloads the file and gives its local path after `Downloaded to:`. Do not use inbound filenames as shell code. `getFile` only serves files up to 20 MB.

```json
{"method": "getFile", "params": {"file_id": "<file_id from current request>"}}
```

Read images with the image-capable `read` tool and load the `pdf` skill for PDFs.
For voice/audio, use an available transcription tool.

## Edit a sent message

Take `result.message_id` from the send's result.

```json
{"method": "editMessageText", "params": {"message_id": 42, "text": "Updated content", "parse_mode": "Markdown"}}
```

## Other endpoints

Same pattern for: `deleteMessage`, `forwardMessage`.
