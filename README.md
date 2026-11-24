# Bilingual Subtitles for Crunchyroll

<p align="center">
  <b>High-Precision AI Bilingual Subtitle Extension for Crunchyroll</b><br>
  <span>Real-time subtitle translation powered by LLMs with Absolute Cue ID Anchoring</span>
</p>

<p align="center">
  <a href="README_zh.md"><b>中文文档 (Chinese Documentation)</b></a>
</p>

---

## Overview

**Bilingual Subtitles for Crunchyroll** is a Manifest V3 Chrome extension that reads Crunchyroll subtitle tracks (including embedded player iframes) and displays a second language using official subtitles, a custom Large Language Model (LLM), or Google translation.

**Absolute Cue IDs** and the **PAL-Align text format** associate each translation with its source cue, avoiding confusion between batch positions and episode-wide IDs. Translation quality depends on the source and provider; incomplete responses are retried rather than saved as finished translations.

---

## Features

- **AI Bilingual Subtitles**: Real-time dual-language subtitle overlay supporting custom OpenAI-compatible LLMs (OpenRouter, DeepSeek, Kimi, OpenAI, and local servers).
- **Current Cues First on Seek**: Absolute Cue IDs preserve correspondence, while obsolete preload requests are cancelled to prioritize the new position.
- **Auto-Repair Dropped Cues**: Intelligent micro-retry mechanism automatically recovers skipped sentences or sound effects.
- **Typewriter Token Streaming**: Real-time token-by-token streaming translation reduces initial display latency.
- **In-Player Customization**: Adjust font size, text colors, background opacity, subtitle delay, position locking, and vertical positions directly inside the video player or extension popup.
- **Persistent Translation Cache**: Reuse completed translations after refreshing, isolated by source text, target language, and translation settings.
- **Translation Status and Retranslation**: Inspect queue, rate-limit, retry, and error states, and retranslate the current cue.
- **Subtitle History**: Search source text and translations, seek by timestamp, and copy individual entries.
- **32 Global Target Languages + Off Mode**: Supports translation into 32 target languages plus an explicit option to disable dual subtitles.
- **15 Localized UI Locales**: Settings interface and in-player tools translated across 15 native locales with RTL support for Arabic.

---

## Language Capabilities

### Supported Target Languages (32 Languages + Off)
The translation engine supports output into **32 global target languages** (plus `Off (Disable Dual Subtitles)`):

| Region / Family | Languages Supported |
| :--- | :--- |
| **East Asian** | Simplified Chinese (`zh-CN`), Traditional Chinese (`zh-HK`), Japanese (`ja-JP`), Korean (`ko-KR`) |
| **European & Western** | English (`en-US`), Spanish - LA (`es-419`), Spanish - ES (`es-ES`), Portuguese - BR (`pt-BR`), French (`fr-FR`), German (`de-DE`), Italian (`it-IT`), Russian (`ru-RU`), Polish (`pl-PL`), Dutch (`nl-NL`), Swedish (`sv-SE`), Finnish (`fi-FI`), Norwegian (`no-NO`), Danish (`da-DK`), Czech (`cs-CZ`), Hungarian (`hu-HU`), Romanian (`ro-RO`), Ukrainian (`uk-UA`), Greek (`el-GR`) |
| **Middle Eastern & Asian** | Arabic (`ar-SA`), Turkish (`tr-TR`), Hebrew (`he-IL`), Hindi (`hi-IN`), Vietnamese (`vi-VN`), Thai (`th-TH`), Indonesian (`id-ID`), Malay (`ms-MY`), Tagalog (`tl-PH`) |

### Supported UI Locales (15 Languages)
The extension UI is internationalized across **15 native locales**:

- English (`en`), Simplified Chinese (`zh_CN`), Traditional Chinese (`zh_TW`), Japanese (`ja`), Korean (`ko`)
- Spanish (`es`), French (`fr`), German (`de`), Russian (`ru`), Portuguese - BR (`pt_BR`)
- Vietnamese (`vi`), Thai (`th`), Indonesian (`id`), Malay (`ms`), Arabic (`ar`)

---

## Installation Guide

1. Clone or download this repository:
   ```bash
   git clone https://github.com/NINIYOYYO/crunchyroll-bilingual-subtitles.git
   ```
2. Open Google Chrome and navigate to `chrome://extensions/`.
3. Enable **Developer mode** in the top-right corner.
4. Click **Load unpacked** and select the extension directory.

After updating the extension files, reload the extension at `chrome://extensions/` and refresh Crunchyroll.

---

## Usage & Configuration

1. Click the extension icon in the toolbar to open the settings panel.
2. Select your desired **Target Language** from the dropdown (32 languages available, or **Off (Disable Dual Subtitles)** to disable the overlay).
3. Select the preferred **Translation Mode**:
   - **Official First, AI Fallback**: Keeps official subtitles and translates source cues outside their time coverage. Coverage detection is based on timeline overlap rather than evaluating official translation quality.
   - **Force AI Translation**: Translates all subtitles using AI for maximum contextual consistency.
   - **Official Only**: Displays official native subtitles without AI intervention.
4. When using the custom AI engine, configure the provider settings below. OpenRouter requires a valid API key:
   - **API Endpoint URL**: OpenAI-compatible endpoint (Default: `https://openrouter.ai/api/v1/chat/completions`; base URLs such as `https://openrouter.ai/api/v1` are auto-completed). Public endpoints must use `HTTPS`; plain `HTTP` is only permitted for `localhost` / `127.0.0.1`.
   - **Model Name**: Default: `nvidia/nemotron-3-super-120b-a12b:free`. You can enter any model ID supported by your provider.
   - **API Key**: Your provider access key.
   - **Reasoning Effort, Streaming & Auto-Repair**: Toggle model reasoning on/off, toggle token-by-token streaming, and toggle automatic missing-cue repair.
5. Click **Save translation settings**. Changes apply live to open Crunchyroll players without reloading the page. Changing batch size, concurrency, RPM, streaming, or preload settings preserves completed translations; changing the language, model, or subtitle source starts a new translation session.

### Permissions & Privacy

- **Minimal Static Host Permissions**: By default, the extension only requests host access to `*://*.crunchyroll.com/*`, `https://translate.googleapis.com/*`, and `https://openrouter.ai/*`.
- **Optional Host Permissions for Custom Endpoints**: When you configure a custom AI endpoint on another origin (such as OpenAI, DeepSeek, or a local server on `http://localhost/*`), Chrome prompts you to grant optional host permission for that specific origin when you click **Save translation settings**.
- **Local Storage Only**: Settings and completed subtitle translations are stored locally in `chrome.storage.local`. API keys are read directly by the background service worker and are never stored in the translation cache or exposed to page scripts.

### Preloading and Recovery

- The default preload window is **60 seconds**, configurable from 10 to 600 seconds. **Pretranslate the whole episode** processes all remaining subtitles during playback and may use more API credits.
- While paused, only current subtitles are translated. Seeking, changing episodes, and closing the page cancel obsolete requests. Cancellation cannot guarantee that a provider reverses charges for work already performed.
- Transient errors and disconnections retry a limited number of times. Source-text fallbacks are not cached as successful translations. Authentication, balance, and invalid-parameter errors stop automatic retries until settings are saved again.
- English source subtitles are preferred, with other available languages used when English is absent. Translation requires an available subtitle track.
- ASS drawing instructions are excluded from dialogue; multi-layer and frame-by-frame signs are deduplicated, and complex typesetting is rendered as plain text.

### Subtitle Appearance and Position

Both the extension popup and the in-player **Subtitle tools -> Appearance** tab support font size, text color (including automatic source-based coloring), background opacity, position locking, and subtitle time offset (-10 to +10 seconds). Changes save automatically and apply immediately to open players without reloading. Positive time offsets delay subtitles; negative offsets show them earlier.

Clicking a subtitle leaves it in place; dragging starts after a 5-pixel movement and stays bounded inside the player. **Reset position** restores centered positioning without changing style settings; **Reset all styles** restores default font size, color, opacity, lock state, and time offset.

### Translation Tools and Subtitle History

Click the **SVG subtitle icon (Subtitle tools)** between the playback speed and settings controls on the player's bottom right, then choose **Appearance** or **Translation & history**. The single entry follows the native control bar's visibility instead of staying in a top corner. The menu opens above the controls and closes with Escape or an outside click, and repositions for fullscreen and player reconstruction. Appearance settings also remain available in the extension popup.

The **Translation & history** tab shows progress, queue and rate-limit states, and failure details. **Retranslate current subtitles** bypasses the old cache for the active AI cue and replaces its translation. Official subtitles are not retranslated; new requests may use API credits.

The history lists the current subtitle track with source text and available translations. Search either language, click a timestamp to seek, or copy an individual entry. Untranslated entries show a pending state; opening the panel does not translate the whole episode. Pages contain at most 50 entries, and the list stops refreshing when closed.

Completed translations are saved in this browser's local extension storage and can be reused after refreshing. The cache keeps at most 4,000 entries within an approximately 2 MiB serialized size budget, evicting older records when full. It stores opaque SHA-256 keys and translated text without API keys or raw endpoint addresses. **Clear translation cache** removes the persistent cache while keeping translations already displayed on the current page; newly completed translations are cached normally. Translation continues if storage is unavailable.

---

## Testing

Run the source-based regression test suite with Node.js (v20+) from the project root:

```bash
npm test
```

or directly with:

```bash
node --test tests/*.test.mjs
```

The tests exercise source code with simulated players and APIs, including cancellation, audio changes, official-track gaps, ASS/VTT parsing, streaming failures, preload limits, persistent caching, retranslation, history panel, locale completeness, and drag interactions. They do not replace end-to-end validation with a real Crunchyroll account.

---

## License

This project is licensed under the **GNU General Public License v3.0** - see the [LICENSE](LICENSE) file for the full license text.

---

## Contributing

Contributions are welcome! Feel free to submit issues and pull requests.
