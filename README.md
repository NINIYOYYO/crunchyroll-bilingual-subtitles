# Crunchyroll AI Bilingual Subtitles

<p align="center">
  <b>High-Precision AI Bilingual Subtitle Extension for Crunchyroll</b><br>
  <span>High-performance subtitle translation powered by LLMs with Absolute Cue ID Anchoring</span>
</p>

<p align="center">
  <a href="README_zh.md"><b>中文文档 (Chinese Documentation)</b></a>
</p>

<p align="center">
  <img src="assets/en.png" width="400" alt="Settings Panel" />
</p>

---

## Overview

**Crunchyroll AI Bilingual Subtitles** is a Chrome extension that reads Crunchyroll subtitle tracks and displays a second language using official subtitles, a custom Large Language Model (LLM), or Google translation.

**Absolute Cue IDs** and the **PAL-Align text format** associate each translation with its source cue, avoiding confusion between batch positions and episode-wide IDs. Translation quality depends on the source and provider; incomplete responses are retried rather than saved as finished translations.

---

## Features

- **AI Bilingual Subtitles**: Real-time dual-language subtitle overlay supporting custom LLMs (DeepSeek, Kimi, OpenAI-compatible APIs).
- **Current Cues First on Seek**: Absolute Cue IDs preserve correspondence, while obsolete preload requests are cancelled to prioritize the new position.
- **Auto-Repair Dropped Cues**: Intelligent micro-retry mechanism automatically recovers skipped sentences or sound effects.
- **Typewriter Token Streaming**: Real-time token-by-token streaming translation reduces initial display latency.
- **In-Player Customization**: Adjust font size, text colors, shadows, and vertical positions directly overlaying the video player.
- **Persistent Translation Cache**: Reuse completed translations after refreshing, isolated by episode, subtitle content, and translation settings.
- **Translation Status and Retranslation**: Inspect queue, rate-limit, retry, and error states, and retranslate the current cue.
- **Subtitle History**: Search source text and translations, seek by timestamp, and copy individual entries.
- **32 Global Target Languages**: Supports translation into 32 global target languages (Chinese, English, Japanese, Korean, Spanish, French, German, etc.).
- **15 Localized UI Locales**: Settings interface fully translated across 15 native locales.

---

## Language Capabilities

### Supported Target Languages (32 Languages)
The translation engine supports output into **32 global target languages**:

| Region / Family | Languages Supported |
| :--- | :--- |
| **East Asian** | Simplified Chinese (`zh-CN`), Traditional Chinese (`zh-HK`), Japanese (`ja-JP`), Korean (`ko-KR`) |
| **European & Western** | English (`en-US`), Spanish - LA (`es-419`), Spanish - ES (`es-ES`), Portuguese - BR (`pt-BR`), French (`fr-FR`), German (`de-DE`), Italian (`it-IT`), Russian (`ru-RU`), Polish (`pl-PL`), Dutch (`nl-NL`), Swedish (`sv-SE`), Finnish (`fi-FI`), Norwegian (`no-NO`), Danish (`da-DK`), Czech (`cs-CZ`), Hungarian (`hu-HU`), Romanian (`ro-RO`), Ukrainian (`uk-UA`), Greek (`el-GR`) |
| **Middle Eastern & Asian** | Arabic (`ar-SA`), Turkish (`tr-TR`), Hebrew (`he-IL`), Hindi (`hi-IN`), Vietnamese (`vi-VN`), Thai (`th-TH`), Indonesian (`id-ID`), Malay (`ms-MY`), Tagalog (`tl-PH`) |

### Supported UI Locales (15 Languages)
The extension settings UI is fully internationalized across **15 native locales**:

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

---

## Usage & Configuration

1. Click the extension icon in the toolbar to open the settings panel.
2. Select your desired **Target Language** from the dropdown (32 languages available).
3. Select the preferred **Translation Mode**:
   - **Official First, AI Fallback**: Keeps official subtitles and translates source cues outside their time coverage. This checks timing coverage, not the accuracy of the official translation.
   - **Force AI Translation**: Translates all subtitles using AI for maximum contextual consistency.
   - **Official Only**: Displays official native subtitles without AI intervention.
4. When using the custom AI engine, configure the provider settings below. OpenRouter requires a valid API key:
   - **API Endpoint**: OpenAI-compatible endpoint (Default: `https://openrouter.ai/api/v1`)
   - **Model Identifier**: Default: `nvidia/nemotron-3-super-120b-a12b:free`. You can also enter another model ID supported by your provider.
   - **API Key**: Your provider access key
   - **Reasoning Effort & Auto-Repair**: Toggle reasoning effort level and automatic missing cue repair.
5. Click **Save translation settings**. Open players update without reloading. Changing batch size, concurrency, RPM, streaming, or preload settings preserves completed translations; changing the language, model, or subtitle source starts a new translation session.

### Preloading and recovery

- The default preload window is **60 seconds**, configurable from 10 to 600 seconds. **Pretranslate the whole episode** processes all remaining subtitles during playback and can use more API credits.
- While paused, only current subtitles are translated. Seeking, changing episodes, and closing the page cancel obsolete requests. Cancellation cannot guarantee that a provider reverses charges for work already performed.
- Transient errors and disconnections retry a limited number of times. Source-text fallbacks are not cached as successful translations. Authentication, balance, and invalid-parameter errors stop automatic retries until settings change.
- English source subtitles are preferred, with other available languages used when English is absent. Translation requires an available subtitle track.
- ASS drawing instructions are excluded from dialogue; styling and complex typesetting are rendered as plain text.

### Translation tools and subtitle history

Click the **SVG subtitle icon (Subtitle tools)** between the playback speed and settings controls on the player's bottom right, then choose **Appearance** or **Translation & history**. The single entry follows the native control bar's visibility instead of staying in a top corner. The menu opens above the controls and closes with Escape or an outside click. It repositions for fullscreen and player reconstruction. If the native toolbar is not available yet, the entry waits for it; appearance settings remain available in the extension popup.

The **Translation & history** tab shows progress, queue and rate-limit states, and failure details. **Retranslate current subtitle** bypasses the old cache for the active AI cue and replaces its translation. Official subtitles are not retranslated; new requests may use API credits.

The history lists the current subtitle track with source text and available translations. Search either language, click a timestamp to seek, or copy an individual entry. Untranslated entries show a pending state; opening the panel does not translate the whole episode. Pages contain at most 50 entries, and the list stops refreshing when closed.

Completed translations are saved in this browser's local extension storage and can be reused after refreshing. Cache entries are isolated by episode, source subtitles, target language, engine, endpoint, model, and reasoning settings. The cache keeps at most 4,000 entries within an approximately 2 MiB serialized size budget, evicting older records when full. It stores translations but no API keys or raw endpoint addresses. **Clear translation cache** removes the persistent cache while keeping translations already displayed on the current page; newly completed translations are cached normally. Translation continues if storage is unavailable.

---

## License

This project is licensed under the **GNU General Public License v3.0** - see the [LICENSE](LICENSE) file for details.

---

## Contributing

Contributions are welcome! Feel free to submit issues and pull requests.

Subtitle appearance changes save automatically and apply immediately from either the popup or the player's style panel. Clicks leave subtitles in place; dragging starts after a 5-pixel movement. Position locking, subtitle delay, position reset, and style reset are available. After updating the extension files, reload the extension at `chrome://extensions/` and refresh Crunchyroll.

Run the source-based regression tests with Node.js from the project root:

```bash
node --test tests/*.test.mjs
```

The tests exercise source code with simulated players and APIs, including cancellation, audio changes, official-track gaps, ASS parsing, streaming failures, preload limits, persistent caching, retranslation, and the history panel. They do not replace end-to-end validation with a real Crunchyroll account.
