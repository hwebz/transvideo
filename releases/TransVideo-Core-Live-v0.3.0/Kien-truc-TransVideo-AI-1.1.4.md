# Báo cáo kiến trúc TransVideo AI 1.1.4

**Khảo sát bản extension đang được cài trên Brave, ngày 22/12/2026**

## 1. Tóm tắt tổng quan

TransVideo AI là một hệ thống dịch video khi đang xem, triển khai dưới dạng Chrome Extension Manifest V3. Kiến trúc kết hợp xử lý trong trình duyệt, xử lý âm thanh trong một offscreen document, điều phối qua service worker và gọi dịch vụ AI từ xa.

Điểm quan trọng nhất của hệ thống là **có nhiều đường lấy nội dung lời thoại**. Nếu video đã có phụ đề, extension tận dụng phụ đề. Nếu chỉ có âm thanh, nó tìm nguồn media để nhận dạng trước theo từng đoạn hoặc thu âm theo thời gian thực. Văn bản sau đó đi qua bộ điều phối dịch, bộ tổng hợp giọng nói và bộ đồng bộ với thời gian phát video. Mỗi giai đoạn có cơ chế dự phòng và cache riêng.

| Hạng mục | Kết quả khảo sát |
|---|---|
| Tên đầy đủ | TransVideo AI — Video Translator, Subtitles & Dubbing |
| Phiên bản | **1.1.4** |
| Extension ID | `aofdelmbkdeegjindlaacklmgjlenedm` |
| Hồ sơ Brave | `Default`. Có mục đăng ký cài đặt tương ứng trong Secure Preferences, danh sách lý do vô hiệu hóa rỗng. |
| Nền tảng | Chromium Extensions, Manifest V3, Chrome tối thiểu 116 |
| Trang chủ khai báo | `https://selltool.vn/transvideo/extension` |
| Công nghệ | JavaScript ES modules, HTML, CSS, DOM, Fetch, WebSocket, Web Audio, AudioWorklet, WebCrypto, Cache Storage |
| Gói đã cài | 92 tệp, khoảng 3,65 MiB (3.823.481 byte), gồm 58 JS, 24 JSON, 5 PNG, 3 HTML, 2 CSS |
| Mã thực thi content | `src/content/content-bundle.js` khoảng 1,17 MiB. Các module JS tương ứng cũng có trong gói, thuận tiện cho phân tích. |
| Đồ thị mã nguồn | Codebase Memory MCP lập chỉ mục 2.090 nút, 6.614 quan hệ, nhận diện 18 lớp. Các số liệu đồ thị bao gồm cả mã đóng gói và module gốc, có thể có biểu diễn trùng. |
| Kiểu kiến trúc | Event-driven, nhiều ngữ cảnh thực thi, adapter theo loại nguồn video, pipeline xử lý bất đồng bộ, cache cục bộ và API từ xa |
| Sáu website mặc định | YouTube, Bilibili, Douyin, TikTok, Xiaohongshu, RedNote. Có khả năng thêm domain theo cấu hình. |
| ASR (nhận dạng giọng nói) | Cloud ASR của hệ thống Selltool, với nhánh guest, tài khoản và API key |
| Dịch (MT/LLM) | Chrome Translator nếu khả dụng, Google, Edge, Bing, Yandex, MyMemory, AI qua Selltool hoặc API key riêng (BYOK) |
| TTS (tổng hợp giọng nói) | Google Translate TTS, Edge/Bing Neural TTS, TransVoice Pro/Pre qua máy chủ, hỗ trợ phát kiểu Web Speech |

**Nguồn khảo sát.** Đọc trực tiếp `manifest.json`, cấu trúc và mã JavaScript trong thư mục cài đặt, kiểm tra thông tin đăng ký của Brave, lập đồ thị lời gọi và đối chiếu các hàm triển khai. Báo cáo mô tả logic bản 1.1.4 và giá trị mặc định trong mã. Chưa thực nghiệm phát video, bắt âm thanh, gửi yêu cầu API, đo độ trễ, đọc dữ liệu cấu hình/tài khoản thực tế hoặc xác minh hạ tầng phía Selltool. Những tính năng phụ thuộc website, trình duyệt và nhà cung cấp có thể hoạt động khác nhau lúc chạy.

## 2. Sơ đồ kiến trúc tổng thể

```mermaid
flowchart TB
    U[Người dùng] --> UI[Popup / Options]
    U --> O[Overlay trên video]
    subgraph TAB[Tab website]
        V[Video / CC / DOM / Media CDN]
        H[page-hook.js - MAIN world]
        L[loader.js + content-bundle.js - ISOLATED world]
        C[TransVideoLiveController]
        A[AdapterRegistry và 4 nhóm adapter]
        P[VideoSyncController / DubbingPlayer / Overlay]
        V --> H
        H <-->|window.postMessage| L
        L --> C
        C <--> A
        A --> V
        C --> P
        P --> V
        O --- P
    end
    UI <-->|chrome.runtime| SW[Service worker]
    C <-->|runtime / tabs messages| SW
    SW <--> OFF[Offscreen document]
    V -. Thu âm tab hoặc media element .-> OFF
    OFF --> PCM[PCM 16 kHz / VAD / WAV / Ogg Opus]
    PCM --> SW
    SW --> ASR[Selltool Cloud ASR]
    ASR --> SW
    SW <--> TR[Translation Coordinator]
    TR <--> TP[Chrome Translator / Selltool / API riêng / dịch miễn phí]
    SW <--> TTS[TTS Coordinator]
    TTS <--> VP[Google / Microsoft / TransVoice]
    SW <--> S[Local / Session Storage + Cache Storage]
```

Các ranh giới thực thi rất quan trọng. MAIN world chia sẻ môi trường JavaScript với website để quan sát player và request. ISOLATED world có bộ điều khiển riêng của extension và dùng API extension để giao tiếp. Service worker giữ các quyền mạng, xác thực và quản lý công việc. Offscreen document cung cấp ngữ cảnh có Web Audio và DOM cần thiết cho xử lý âm thanh ngay cả khi popup đóng. Đây là cách triển khai phù hợp với mô hình Manifest V3. [Chrome scripting](https://developer.chrome.com/docs/extensions/reference/api/scripting), [Chrome service worker](https://developer.chrome.com/docs/extensions/develop/concepts/service-workers/lifecycle).

## 3. Bản đồ các module

Các đường dẫn dưới đây tính từ thư mục cài đặt `1.1.4_0/`. Ký hiệu `dòng` là dòng mã của phiên bản đã khảo sát.

| Tầng | Module / lớp chính | Trách nhiệm | Dữ liệu hoặc đầu ra |
|---|---|---|---|
| Khởi động | `manifest.json` | Khai báo service worker, popup, options, quyền website và Chromium API | Cấu hình extension |
| Giao diện | `src/popup/popup.{html,js,css}` | Bật/tắt, cấu hình nhanh, trạng thái tài khoản, bắt/dừng âm thanh tab, xem thông tin dịch vụ | Lệnh IPC và settings |
| Giao diện | `src/options/options.{html,js,css}` | Cấu hình chi tiết provider, giọng đọc, ngôn ngữ, website, giao diện, cache, API key | Settings, các thao tác quản lý |
| Khởi động trang | `src/content/loader.js`, `content-bundle.js` | Kiểm tra website hợp lệ, khởi động controller, tránh chạy trùng và giữ video khi cần nạp trước | Controller theo document/frame |
| Kết nối với website | `src/content/page-hook.js` | Quan sát `fetch`, XHR, player, URL, nguồn phụ đề; hỗ trợ khóa phát, theo dõi SPA | URL media, phụ đề, tín hiệu navigation |
| Điều phối frontend | `src/content/controller.js` / `TransVideoLiveController` (dòng 878–6188) | Chọn video, khởi động/hủy pipeline, adapter, cache, lịch xử lý, tiến trình, đồng bộ, chuyển video và seek | Cues, TTS payload, trạng thái buffer |
| Hiển thị | `src/content/overlay.js` / `PlayerOverlay` | Hiển thị phụ đề, tiến trình xử lý, các thao tác trên video, tùy chỉnh vị trí và kiểu chữ | DOM overlay |
| Điều khiển player | `src/content/player-bar-injector.js` / `PlayerBarInjector`, `popout-pip.js` / `PopoutCinemaController`, `InPageVideoPinner` | Nút điều khiển trên player, giao diện cinema hoặc popout/PiP | Điều khiển và bố cục player |
| Bộ đăng ký adapter | `src/adapters/registry.js` / `AdapterRegistry` | Đăng ký nhóm và adapter theo host/DOM/context, sắp xếp theo priority | Danh sách adapter phù hợp |
| Nguồn phụ đề | `src/adapters/groups/caption-track.js` | YouTube timedtext, Bilibili CC, HTML5 text tracks | Cues có timestamps |
| Nguồn phụ đề động | `src/adapters/groups/dom-observer.js` | Theo dõi caption DOM, tách speaker, tạm thời và câu hoàn chỉnh | Live text segments |
| Nguồn âm thanh | `src/adapters/groups/audio-prefetch.js` | Chọn nguồn tải trước, fallback captureStream và tab capture | Media candidates hoặc PCM/VAD chunks |
| Điều phối backend của extension | `src/background/service-worker.js` | IPC, xác thực, request mạng, quản lý tab, cache, ASR, dịch và TTS, hủy job | Kết quả xử lý trả về content |
| Audio runtime | `src/offscreen/offscreen.html`, `offscreen.js`, `pcm-worklet.js` | Decode, resample, nén, capture, phát audio, cầu nối Edge TTS | PCM mono, WAV/Ogg hoặc audio phát |
| Tách media | `src/core/mp4-audio-extractor.js`, `hls-audio-fetcher.js` | MP4 Range, AAC ADTS, HLS master/media, audio MPEG-TS và phân đoạn | Audio bytes và thông tin thời lượng |
| Xử lý tiếng nói | `src/core/silence-splitter.js`, `live-vad.js`, `ogg-opus.js`, `vod-asr-recovery.js` | Cắt theo lời thoại và khoảng lặng, nhận biết hoạt động giọng nói, nén, retry ASR và căn lại timestamps | Audio slice và ASR segments |
| Xử lý phụ đề | `src/core/subtitle-parser.js`, `sentence-stitcher.js`, `subtitle-splitter.js` | Parse định dạng, chuẩn hóa/ghép/tách câu, khử lặp biên, layout phụ đề | Cue thống nhất |
| Dịch | `src/adapters/translators/index.js` / `TranslatorCoordinator` và các adapter con | Điều phối các engine, giữ ngữ cảnh, batch, fallback và LRU | Cue đã dịch, engine, story profile |
| Tổng hợp giọng | `src/adapters/tts/index.js` / `TtsCoordinator`, `PrioritySlotPool`, `edge-free-tts.js`, `google-tts.js` | Dịch text thành audio theo giọng đã chọn, nhóm câu, căn hàng, retry và giới hạn song song | TTS audio payload |
| Lập lịch | `src/core/chunk-scheduler.js` / `ChunkScheduler`, `tts-block-planner.js` / `OrderedTtsQueue` | Lập lịch vùng sắp phát, xử lý trước, giới hạn lookahead, commit đúng thứ tự | Trạng thái chunk và block |
| Đồng bộ | `src/content/dubbing-player.js` / `DubbingPlayer`, `src/content/video-sync.js` / `VideoSyncController`, `src/core/timeline-dub-scheduler.js` | Căn timeline clip audio, pause/resume/seek, tốc độ đọc, ducking âm gốc, phục hồi phát | Âm thanh và video đồng bộ |
| Lưu trữ | `src/core/video-store.js` / `VideoCacheStore`, `cache.js` / `LruCache` | Chuẩn hóa định danh video, lưu phụ đề và metadata bền vững, cache audio trong RAM, LRU/TTL, khôi phục một phần hoặc đầy đủ | Cache index, cues, kết quả TTS trong RAM |
| Tích hợp dịch vụ | `src/core/selltool-api.js` / `SelltoolApiClient` | Account, ticket guest, API v1, seat/quota, ASR, LLM, TTS, media probe | HTTP JSON và audio base64 |
| Bảo mật | `src/core/security-guards.js`, `key-vault.js`, `rea-security.js`, `rea-files.json` | Kiểm tra sender/URL, cấu hình đặc quyền, mã hóa key, xác thực toàn vẹn extension | Key/token, verdict, URL hợp lệ |
| Nền tảng chung | `src/core/constants.js`, `site-allowlist.js`, `i18n.js`, `voices.js`, `pronunciation-dict.js`, `feed-dwell.js`, `op-queue.js` | Cấu hình mặc định, domain, ngôn ngữ UI, catalog giọng, từ điển phát âm, quản lý feed và hàng đợi tác vụ | Tiện ích dùng xuyên suốt |

## 4. Cơ chế kích hoạt và chọn nguồn video

Manifest không khai báo `content_scripts` tĩnh. Service worker đăng ký chúng động theo danh sách website được bật, bằng `chrome.scripting.registerContentScripts` khi cài đặt/khởi động và cập nhật cấu hình.

| Bước | Cơ chế |
|---|---|
| 1. Đăng ký script | `tv-site-hook-main` tải `page-hook.js` trong MAIN world. `tv-site-loader-iso` tải `content-bundle.js` và `loader.js` trong ISOLATED world. Cả hai ở `document_start`, `allFrames: true`, tồn tại qua phiên trình duyệt. |
| 2. Kiểm tra phạm vi | `site-allowlist.js` và loader kiểm tra hostname, preset enabled và custom domain. Loader có kiểm tra trang grid/search/feed và video nhỏ. |
| 3. Dò nguồn media | Hook theo dõi request/response qua `fetch`, `XMLHttpRequest`, URL `<video>`, metadata JSON, player API, performance entries và dữ liệu React trong một số website. |
| 4. Giữ đúng video | Controller chọn video thích hợp, kiểm tra intersection, identity, thời lượng nguồn audio, URL chuẩn và thế hệ pipeline. Các cơ chế này giảm nguy cơ lấy nhầm video khi trang có nhiều video hoặc chuyển feed nhanh. |
| 5. Restore cache | Nếu video có bản dịch đã xử lý, controller phục hồi trước. Cache đầy đủ có thể bỏ qua ASR và dịch. Khi chỉ thay đổi voice, hệ thống có thể tổng hợp lại âm thanh từ văn bản đã lưu. |
| 6. Chọn adapter | `resolveMatchingAdapters()` lọc theo hostname, DOM và ngữ cảnh, ưu tiên giá trị priority nhỏ hơn. Khi thất bại, controller có thể chuyển sang adapter tiếp theo hoặc co-pilot capture. |
| 7. Chuyển video | Theo dõi thay đổi History API, điều hướng SPA, sự kiện player và identity. Hủy job cũ, dọn audio, khởi tạo lại controller/pipeline khi cần. Feed dwell mặc định 2 giây giúp tránh xử lý video bị lướt qua nhanh. |

Nguồn mã chính `service-worker.js` dòng 594–636, 640–751, `loader.js`, `page-hook.js` dòng 1910–2087, `controller.js` dòng 2095–2642 và 2785–3425, `feed-dwell.js` dòng 10–11.

### Bốn nhóm adapter và đường dự phòng

| Thứ tự tùy ngữ cảnh | Nhóm | Cách thu nội dung | Trường hợp thường gặp |
|---|---|---|---|
| Ưu tiên cao | `caption-track` | Lấy track phụ đề có sẵn từ player, timedtext hoặc HTML5 TextTrack | YouTube timedtext (priority 10), Bilibili CC (12), HTML5 (25) |
| Ưu tiên theo website | `dom-observer` | Quan sát DOM chứa caption bằng cơ chế MutationObserver, gom thay đổi và debounce | Google Meet (10), Teams (15), Zoom (16), iQIYI (18), caption mềm generic (27) |
| Nguồn VOD | `audio-prefetch` | Tìm direct media URL, tải/đọc audio theo đoạn, đưa âm thanh qua ASR | Video không phụ đề, nguồn MP4/M4A/HLS có thể truy cập (30) |
| Fallback realtime | `live-tabcapture` | Tự capture media element nếu khả thi, nếu cần yêu cầu người dùng cấp phép capture toàn tab | Livestream, player đòi hỏi capture, media không thể tải trước (adapter universal priority 90) |

Những adapter Meet, Teams, Zoom, iQIYI tồn tại trong mã. Website nằm ngoài sáu preset mặc định cần thỏa allowlist. Khả năng tương thích thực tế còn phụ thuộc cấu trúc player, origin, quyền trình duyệt và trạng thái phụ đề của từng trang.

## 5. Luồng xử lý khi video có sẵn phụ đề

```mermaid
flowchart LR
    CC[Timedtext / CC / TextTrack] --> PARSE[Chuẩn hóa cue]
    PARSE --> TR[Dịch văn bản theo batch]
    TR --> SUB[Phụ đề trên video]
    TR --> TTS[Tổng hợp giọng tùy chọn]
    TTS --> AUDIO[Audio clips + cue IDs]
    AUDIO --> SYNC[Phát theo video.currentTime]
```

| Bước | Chi tiết kỹ thuật |
|---|---|
| Trích xuất | YouTube đọc track và lấy timedtext trong MAIN world, có xử lý URL timedtext có chữ ký. Bilibili đọc CC, website chung đọc HTML5 text tracks. |
| Chuẩn hóa | `subtitle-parser.js` có parser YouTube JSON3/XML, Bilibili JSON, SRT/WebVTT. Đầu ra quy về cue có `id`, `start`, `end`, `text`; sắp xếp, loại text rác, xử lý mốc thời gian. |
| Dịch | Controller gửi cue cho background qua `TV_TRANSLATE_ONLY` hoặc `TV_TRANSLATE_AND_DUB_CUES`; translator chọn provider và giữ liên kết ID/thời gian. |
| Hiển thị | `subtitle-splitter.js` chia câu dài theo kích thước hiển thị và timestamp, overlay chọn nội dung tương ứng `video.currentTime`, có phụ đề song ngữ. |
| Thuyết minh | Nếu bật, tạo audio từ cue đã dịch, đưa vào lịch phát, giảm âm lượng gốc trong lúc phát lời đọc. |

Lợi thế của nhánh này là tận dụng timestamp sẵn có, bỏ qua bước nhận dạng âm thanh từ xa, giảm tải dữ liệu và độ trễ. Với caption live lấy từ DOM, câu có thể được xử lý ngay khi hoàn chỉnh, tránh dịch lặp nội dung đang cập nhật.

## 6. Luồng VOD khi video chưa có phụ đề

```mermaid
sequenceDiagram
    participant C as Content Controller
    participant B as Service Worker
    participant M as CDN / Video Site
    participant O as Offscreen
    participant A as Selltool ASR
    participant T as Translation / TTS
    C->>C: Khóa phát tạm thời nếu cần
    C->>B: TV_PREPARE_VOD_PREFETCH
    B->>M: Tìm và tải media / Range / HLS
    B->>O: Chuẩn bị sample / decode PCM
    O-->>B: sampleKey, chunks, duration
    B-->>C: Kế hoạch xử lý
    loop Các vùng sắp phát
        C->>B: TV_PROCESS_VOD_CHUNK
        B->>O: Cắt / encode audio
        O-->>B: WAV hoặc Ogg Opus
        B->>A: Audio và metadata
        A-->>B: Các câu và timestamp
        B-->>C: ASR cues
        C->>B: TV_TRANSLATE_ONLY / tổng hợp giọng
        B->>T: Văn bản / voice / context
        T-->>B: Cue dịch + audio
        B-->>C: Kết quả
        C->>C: Commit, mở phát khi buffer sẵn sàng
    end
```

### 6.1. Tìm nguồn media và tách audio

| Kỹ thuật | Cơ chế triển khai | Tác dụng |
|---|---|---|
| Direct media | Tìm candidates qua page hook, nguồn player, metadata và bộ phân giải YouTube trong background | Truy xuất nguồn có âm thanh, kể cả site sử dụng nhiều CDN |
| Media probe dự phòng | `SelltoolApiClient.probeMediaStream()` có thể hỏi máy chủ bằng URL video để lấy candidate trực tiếp hoặc signed media-range proxy | Khi nhánh local không tìm được nguồn tải phù hợp và cho phép server resolve |
| HTTP Range MP4 | `probeRemoteMp4AudioIndex()` đọc cấu trúc MP4, chỉ mục audio từ `moov` và các cấu trúc fragmented MP4. `extractAdtsSliceFromRemoteMp4()` đọc range byte của audio AAC cần thiết, đóng ADTS | Hạn chế tải và giải mã toàn bộ video dài |
| HLS | Phân tích master/media playlist, chọn audio/rendition, xử lý segment và byte range, tách AAC từ MPEG-TS, hỗ trợ AES-128 HLS qua key của stream | Thu thập audio từ HLS VOD. Mã nhận diện dấu hiệu DRM và live để chuyển nhánh thích hợp. |
| Full decode | Khi khả thi, ghi media bytes vào Cache Storage tạm và chuyển `cacheUrl` tới offscreen. `decodeAudioData` và chuyển về mono 16 kHz | Tách âm thanh tại trình duyệt, dùng chung PCM cho nhiều slice |
| Hàng rào tài nguyên | Tối đa 160 MiB cho prefetch toàn tệp, cân nhắc Range index từ 28 MiB, trên 2.700 giây (45 phút) ưu tiên Range hoặc chuyển thu âm nếu không thể full decode | Giới hạn RAM/băng thông. Tính khả dụng phụ thuộc loại file và server. |
| Hết hạn URL | Khi MP4 range gặp HTTP 403/410, code có đường làm mới signed URL qua candidate resolver | Phục hồi quá trình xem sau khi link CDN hết hạn |

Nguồn `service-worker.js` dòng 84–95, 1150–1657, 1659–2252, `mp4-audio-extractor.js` dòng 328–898, `hls-audio-fetcher.js` dòng 49–cuối tệp, `offscreen.js` dòng 325–542.

### 6.2. Xử lý tín hiệu âm thanh và ASR

| Giai đoạn | Cơ chế |
|---|---|
| Resampling | Audio giải mã thành `Float32Array` mono 16 kHz. Phù hợp đầu vào nhận dạng giọng nói. |
| Phân đoạn | `silence-splitter.js` tìm khoảng lặng/năng lượng thấp, lập chunk chứa lời thoại, giữ overlap ở biên, có thể gộp nhiều span speech. |
| Compaction | Cắt giảm khoảng lặng giữa các span. Giữ `offsetMap` để chuyển timestamp compacted của ASR về timeline video thật. |
| Encoding | WAV PCM 16 bit mono. Có thể dùng Ogg Opus đối với đoạn dài ít nhất 8 giây khi được yêu cầu và trình duyệt hỗ trợ. Không encode được Opus thì dùng WAV. |
| Cloud ASR | `runCloudASR()` POST audio base64, định dạng, ngôn ngữ, gợi ý tiêu đề video, URL nguồn và tham số gộp cue. Server trả segments có mốc thời gian. |
| Phục hồi | `runVodAsrWithSplitRecovery()` chia đôi các slice lỗi/timeout để thử lại và giữ phần đã xử lý. Lỗi tài khoản/seat có nhánh xử lý riêng. |
| Chống caption ảo | Bỏ qua slice im lặng, lọc ASR filler và câu không có lời thoại, kiểm tra tỷ lệ thời gian lời nói. Ngưỡng 5% đối với vùng ít nhất 4 giây. |
| Ghép câu | `sentence-stitcher.js` xử lý câu vắt qua biên chunk và loại lặp ở đoạn chồng. `subtitle-parser.js` chia/ghép segment khi cần. |

**ASR là thành phần cloud trong bản khảo sát.** Phân đoạn, VAD, mã hóa và khôi phục timestamp nằm phía trình duyệt. Model nhận dạng cụ thể và chất lượng ASR thực tế do server quyết định, không xác định được chỉ từ mã client.

### 6.3. Chiến lược lập lịch video dài

| Cấu hình | Cách xử lý được xác nhận trong mã |
|---|---|
| Dịch miễn phí/luồng thông thường | Tạo chunk theo khoảng lặng và `targetDurSec` (controller gửi 60 giây khi prefetch). Video <= 78 giây có xu hướng xử lý trọn trong một vùng. Dùng `ChunkScheduler` với lookahead 60 giây. |
| AI và có macro plan, video <= 180 giây | `buildHybridAiVodWindows()` sinh một cửa sổ bao toàn video. |
| AI và có macro plan, video > 180 giây | Cửa sổ đầu mục tiêu 50 giây, các cửa sổ nối tiếp khoảng 100 giây, overlap 1,5 giây, căn biên về khoảng lặng nếu có. Lookahead AI mặc định 75 giây. |
| Tổng hợp giọng trong nhánh ordered TTS | `planTtsAnchorBlocks()` tạo block theo cue, tham số mặc định khoảng 10–20 giây. Controller sử dụng `OrderedTtsQueue` với 4 worker, 1 block mở đầu, lookahead 60 giây, soft rescue 8 giây và hard timeout 120 giây. |
| Tạm dừng, seek và chuyển tab | Scheduler tái ưu tiên vùng gần thời điểm mới, đánh dấu vùng đã xử lý, hủy tác vụ ngoài phạm vi và giải phóng sample. Các kết quả TTS được commit theo thứ tự liên tục. |

Các số trên là tham số trong mã và điều kiện áp dụng. Ví dụ giá trị 10–15 phút trong `planMacroAudioBlocks()` là kích thước kế hoạch macro, còn `buildHybridAiVodWindows()` áp dụng cửa sổ 50/100 giây cho nhánh AI thực tế. Tổng thời gian chờ phụ thuộc tải mạng, tốc độ API, video và cache.

Nguồn `controller.js` dòng 671–867, 4468–5128, 5206–5458, 5460–5924, `tts-block-planner.js` dòng 9–28, 156–228, 241–718, `chunk-scheduler.js`.

## 7. Luồng livestream và thu âm realtime

```mermaid
flowchart LR
    M[Video captureStream] --> VAD[LiveVadSegmenter]
    T[Tab Capture] --> S[Offscreen getUserMedia]
    S --> O[AudioContext âm gốc + Gain]
    O --> L[Loa]
    S --> W[AudioWorklet mono 16 kHz]
    W --> VAD
    VAD --> B[WAV chunks + sessionGen + seq]
    B --> ASR[Cloud ASR]
    ASR --> TR[Dịch nhanh]
    TR --> SUB[Phụ đề live]
    TR --> TTS[Giọng đọc live]
    TTS --> D[Hàng phát live / offscreen]
    D --> L
```

| Thành phần | Cơ chế |
|---|---|
| Media element | `captureStream()` kết hợp `MediaStreamTrackProcessor` khi website/trình duyệt cho phép. Adapter trích audio frame và đưa thẳng vào Live VAD. |
| Toàn tab | `chrome.tabCapture.getMediaStreamId({targetTabId})` do service worker gọi sau khi có quyền, sau đó gửi stream ID cho offscreen dùng `getUserMedia` với nguồn `tab`, `video: false`. Yêu cầu phiên bản Chromium >= 116 phù hợp API này. [Tài liệu Chrome tabCapture](https://developer.chrome.com/docs/extensions/reference/api/tabCapture). |
| Hai nhánh âm thanh | Một AudioContext theo sample rate tự nhiên, qua GainNode để người dùng tiếp tục nghe âm gốc. Một AudioContext 16 kHz, AudioWorklet và output mute để thu PCM phục vụ VAD. |
| VAD | `LiveVadSegmenter` kết hợp RMS dải tiếng nói khoảng 250–3.600 Hz và RMS toàn băng, theo dõi noise floor thích nghi, giữ pre-roll khoảng 300 ms và overlap khoảng 200 ms khi chia cưỡng bức. |
| Kích thước câu live | Tham số lớp mặc định câu đầu tối thiểu 2 giây, giới hạn khoảng 6,5 giây, các câu sau tối thiểu 3 giây và tối đa khoảng 11 giây. Provider/capture có thể truyền tham số khác. |
| Đồng thời và thứ tự | Background khởi động ASR sớm cho các chunk liên tiếp. Commit dịch/TTS qua hàng đợi theo thứ tự để giữ context. Guest ASR còn có hàng đợi riêng tránh nhiều request cùng guest ID. |
| Chống chậm dồn | Nhánh media element có freshness guard, kiểm tra sequence và độ tuổi chunk, bỏ đoạn quá cũ, kiểm tra sessionGen sau ASR/dịch/TTS. Không áp dụng cơ chế giữ video chờ buffer VOD cho luồng live. |
| Đầu ra | `TV_LIVE_VAD_RESULT` chứa cue dịch và TTS payload. Live audio được đưa vào queue đọc, ưu tiên giảm độ trễ. Một số nhánh live ép dùng bộ dịch nhanh và giọng miễn phí để giảm tải. |
| Phiên thu âm | Khi kết thúc audio track, đổi tab, hoặc người dùng dừng capture, hủy session, stop track, đóng AudioContext. Offscreen gửi keepalive mỗi 20 giây trong lúc tab capture còn hoạt động. |

Sự khác biệt giữa VOD và live xuất phát từ nguồn thời gian. VOD có timeline biết trước, cho phép đọc đoạn sắp phát và kiểm soát buffer. Live lấy âm thanh vừa xảy ra, vì vậy phụ đề hoặc giọng đọc có độ trễ tích lũy từ VAD, ASR, dịch, TTS và hàng phát. Mã chủ động tránh lưu các timestamp tương đối của live VAD vào cache timeline VOD.

Nguồn `audio-prefetch.js` dòng 444 trở đi, `live-vad.js`, `pcm-worklet.js`, `offscreen.js` dòng 595–732, `service-worker.js` dòng 2621–2693, 2738–3025, `controller.js` dòng 6030–6186.

## 8. Bộ máy dịch văn bản

`TranslatorCoordinator.translateCues()` quản lý cache, lựa chọn engine, dịch theo batch và dự phòng. Dữ liệu gốc được giữ cùng cue ID, thời gian và metadata để nối lại với video. Có thể gửi thêm ngữ cảnh câu trước và hồ sơ diễn biến cho nhánh AI.

| Chế độ (`translateMode`) | Engine hoặc hướng xử lý | Điều kiện / đặc điểm |
|---|---|---|
| `free_fast` | Chrome Translator nếu khả dụng, sau đó danh sách free web | Default trong mã. Dùng engine on-device khi môi trường hỗ trợ; web fallback nếu cần. |
| `free_edge` | Microsoft Edge Translate | Ưu tiên Edge, các provider khác dự phòng |
| `free_google` | Google GTX và clients5 | Ưu tiên Google, provider khác dự phòng |
| `free_bing` | Bing Translator | Có token web và gọi endpoint dịch |
| `free_yandex` | Yandex web translate | Dịch theo provider Yandex, có fallback |
| `free_mymemory` | MyMemory | Ưu tiên MyMemory, có hạn mức từ nhà cung cấp |
| `ext_auto` | Selltool AI/API Free tự động, fallback qua Chrome Translator hoặc các dịch vụ free | Yêu cầu account theo code |
| `server_api_free` | AI/API Free qua Selltool, batch và retry, fallback web | Yêu cầu account theo code. Live có nhánh translate nhanh. |
| `server_ai` | Dịch AI bằng quota máy chủ, có thể thử BYOK rồi fallback tùy lỗi | Yêu cầu account theo code. Lỗi 401/402/seat có thể chặn fallback. |
| `user_byok` | Gọi trực tiếp provider API người dùng cấu hình | Có giao thức OpenAI-compatible và provider-specific. Bản thân bước dịch BYOK đi trực tiếp từ extension tới provider, ASR vẫn có thể gọi Selltool ở nhánh lấy âm thanh. |

| Tối ưu dịch | Chi tiết |
|---|---|
| Provider chain | Mặc định free là Edge → Google → Yandex → MyMemory → Bing, thứ tự có thể được điều chỉnh theo sức khỏe/cooldown provider. Với provider được chọn tay, chain bắt đầu bằng provider đó. |
| Cache RAM | `LruCache(800)` trong coordinator, key có bucket theo mode/phong cách/video và nội dung. |
| Batch AI/API Free | Dùng giới hạn 60 cue cho server chunk, API Free giới hạn 55 dòng, 5.800 ký tự, 24.000 byte URL theo code. Chia batch an toàn khi cần. |
| Rolling context | Giữ tối đa 6 phần ngữ cảnh gần nhất trong translator, nối tiếp qua các cửa sổ dịch. |
| Story profile | Thể loại, phong cách, tóm tắt trước đó, nhân vật, quan hệ xưng hô và thuật ngữ. Profile được truyền và có cơ chế merge qua đoạn liên tiếp trong nhánh AI để giữ nhất quán. |
| Kiểm tra kết quả | Kiểm tra số dòng kết quả, phát hiện ngoại ngữ chưa dịch hoặc bị trả nguyên văn, thử dịch bổ sung đúng những cue còn thiếu. Nếu tất cả provider thất bại, code có đường trả text gốc (`fallback_source`). |
| Phong cách | `constants.js` chứa các preset như chuẩn, tự nhận diện, cổ trang, kiếm hiệp, anime, review, thuyết minh. Đây là hướng dẫn đưa vào dịch AI. |

**BYOK (Bring Your Own Key).** `user-byok.js` khai báo OpenRouter, Gemini, OpenAI, Anthropic, DeepSeek, DashScope, Groq, Cerebras, SiliconFlow và xAI. API key lấy từ cấu hình được giải mã trong extension. Client gửi văn bản/prompt đến nhà cung cấp theo chế độ đã chọn. Chất lượng, chi phí, model khả dụng và chính sách sử dụng phụ thuộc nhà cung cấp và lựa chọn của người dùng.

Nguồn `adapters/translators/index.js` dòng 25–29, 96–126, 177–756, `user-byok.js`, `transvideo-ai.js`, `free-providers.js`, `google-gtx.js`, `chrome-builtin.js`, `selltool-api.js` dòng 1109–1335.

## 9. Bộ máy tạo giọng đọc (TTS)

| Chế độ / kỹ thuật | Cách hoạt động |
|---|---|
| `off` | Chỉ xử lý và hiển thị phụ đề nếu được bật. |
| `browser_free` | Giọng chọn `free:google` hoặc Edge voice. Tạo bytes âm thanh từ Google Translate TTS hoặc Microsoft/Bing Neural TTS. Đây là chế độ dùng API mạng trong trình duyệt. |
| Google TTS | Nhiều endpoint Google, có chia câu khi vượt giới hạn, retry và khả năng chuyển sang Edge. |
| Edge Neural TTS | Ưu tiên Bing HTTPS `tfettts`, fallback WebSocket; khi chạy từ service worker có thể dùng offscreen bridge để tổng hợp. Dùng pool kết nối WebSocket và tái sử dụng session theo triển khai. |
| Sticky fallback | Nếu Google/Edge lỗi và đổi được sang provider dự phòng, code ghi nhớ lựa chọn theo video/session và voice để giảm đổi giọng qua từng câu. |
| `server_pro` / `server_pre` | TransVoice trên máy chủ, có xác thực tài khoản/API, gọi `/api/web-studio/auto/tts` hoặc `/api/v1/tts`, voice ID, tốc độ, text, có thể gửi nhiều câu cùng lúc. |
| Batch và căn hàng | `TtsCoordinator` hỗ trợ payload `single`, `paragraph`, `batch` và biến thể kết hợp. Khi server trả alignment, clip được liên kết với cue. Có fallback tổng hợp từng dòng khi batch thiếu/hỏng. |
| Quản lý công việc | Global priority pool tối đa 18 slot, concurrency cấu hình Pro single 16, free single 6, batch group 4, tối đa 3 lần thử cho dòng. Cần kết hợp với giới hạn thực tế của provider. |
| Từ điển phát âm | `pronunciation-dict.js` tiền xử lý text theo mapping phát âm, được áp dụng trước tạo giọng khi bật. |
| Cache TTS | `LruCache(200)` lưu kết quả, giúp giảm tổng hợp lặp theo nội dung/voice/cấu hình. |
| Web Speech | DubbingPlayer có đường xử lý payload `browser_speech` và `window.speechSynthesis`. Khả năng sử dụng phụ thuộc payload và voice list của môi trường. |

Nguồn `adapters/tts/index.js` dòng 17–24, 555–cuối tệp, `edge-free-tts.js` dòng 480–cuối tệp, `google-tts.js`, `dubbing-player.js` dòng 1494–1564, `selltool-api.js` dòng 1382–1446.

## 10. Cơ chế đồng bộ phụ đề và thuyết minh

| Vấn đề | Module | Cách giải quyết |
|---|---|---|
| Biết câu nào phải hiển thị | Controller và SubtitleSplitter | Render loop dựa vào `video.currentTime`, tìm cue đang hoạt động và rút gọn/phân dòng theo giao diện. |
| TTS có thời lượng khác câu gốc | DubbingPlayer, `timeline-dub-scheduler.js` | Decode audio, loại bớt khoảng lặng, tính thời lượng clip, giải bài toán dời mốc phát hai chiều (mặc định tối đa 2 giây trước/sau), giữ khoảng cách nhỏ giữa các lượt thoại. |
| Audio nói dài hơn slot | `computeEntryPlaybackRate()` và các hàm playback | Tính tốc độ phát clip phù hợp với slot, tốc độ người dùng và trạng thái burst. Speech rate được clamp 0,75–2,0. |
| Video tự chạy trước khi dịch xong | VideoSyncController và page hook | Giữ video khi đang dò nguồn/buffer nếu bật auto-control, tôn trọng pause của người dùng, nhả khóa khi đủ dữ liệu mở đầu hoặc rơi vào điều kiện phục hồi. |
| TTS và âm thanh gốc xung đột | DubbingPlayer / Offscreen | Duck volume gốc trong lúc nói. Default 0,2, mức âm TTS 100%. Khôi phục volume sau khi clip kết thúc. |
| Hạn chế autoplay và audio context | DubbingPlayer | Các đường phát Audio element, Web Audio và offscreen, hỗ trợ unlock sau tương tác nếu audio bị chặn. |
| Tua video hoặc đổi voice | Controller và player | Hủy/clear audio đang phát, tìm cues mới, seek scheduler, tổng hợp vùng cần thiết; có thể dùng lại transcript và bản dịch cũ nếu phù hợp. |
| TTS không theo kịp | OrderedTtsQueue và controller | Theo dõi vùng đã commit liên tục, có soft rescue, hard timeout, retry và các đường giảm cấp voice/subtitle. |
| Live | DubbingPlayer live queue | Phát utterance theo thứ tự luồng trả về, dùng offscreen khi phù hợp; ưu tiên giảm độ trễ hơn đồng bộ timestamp tuyệt đối. |

Nguồn `controller.js` dòng 3836–4187, `video-sync.js` dòng 288–421, `dubbing-player.js` dòng 424–745, 916–1210, 1233–1694, `timeline-dub-scheduler.js` dòng 10–12, 196 trở đi.

## 11. Giao tiếp nội bộ và trạng thái

| Kênh | Hai phía | Vai trò |
|---|---|---|
| `window.postMessage` | MAIN page hook ⇄ content script | Yêu cầu/cung cấp media, captions và tín hiệu đã dò được. Kiểm tra `event.source`, origin và tag thông điệp. |
| `chrome.runtime.sendMessage` | Popup/options/content → background | Thao tác cấu hình, xác thực, prepare video, ASR, dịch, TTS, cache, capture. |
| `chrome.tabs.sendMessage` | Background → content theo tab/frame | Kết quả live, cập nhật thiết lập, trạng thái enable/suspend, trạng thái TTS. |
| `chrome.runtime.sendMessage` | Background ⇄ offscreen | Cắt/encode PCM, decode media, capture, phát audio, Edge TTS. |
| Cache Storage trung gian | Background ⇄ offscreen | Chuyển media/audio bytes qua `cacheUrl` và `sampleKey`, giảm việc đưa cả tệp vào payload IPC. |
| `chrome.storage.local` / `session` | Extension contexts | Cấu hình, thiết bị, account cache, tab active/remembered, capture state, khôi phục sau service worker restart. |
| `AudioWorkletNode.port` | PCM processor → offscreen | Truyền các frame `Float32Array` cho live VAD. |

### Các IPC message quan trọng

| Nhóm | Tên message theo mã | Handler / mục đích |
|---|---|---|
| Video nguồn | `TV_PREPARE_VOD_PREFETCH`, `TV_PROCESS_VOD_CHUNK`, `TV_RELEASE_SAMPLE` | `handlePrepareVodPrefetch()`, `handleProcessVodChunk()`, giải phóng sample sau dùng |
| Dịch | `TV_TRANSLATE_ONLY`, `TV_TRANSLATE_AND_DUB_CUES` | `handleTranslateAndDub()`; nhánh translate-only không yêu cầu TTS trong handler |
| TTS | `TV_SYNTHESIZE_DUB_ONLY`, `TV_SYNTHESIZE_ANCHOR_BLOCK`, `TV_PREVIEW_VOICE` | Tổng hợp lại giọng, tạo block audio hoặc nghe thử |
| Capture | `TV_START_TAB_CAPTURE`, `TV_STOP_TAB_CAPTURE`, `TV_LIVE_VAD_CHUNK`, `TV_LIVE_VAD_RESULT`, `TV_LIVE_RESET_CONTEXT` | Điều phối capture và realtime pipeline |
| Offscreen audio | `OFFSCREEN_PREPARE_CACHED_MEDIA`, `OFFSCREEN_SLICE_WAV`, `OFFSCREEN_ENCODE_ADTS_SLICE`, `OFFSCREEN_START_TAB_CAPTURE`, `OFFSCREEN_PLAY_AUDIO`, `OFFSCREEN_SYNTH_EDGE_TTS` | Ngữ cảnh Web Audio và PCM bridge |
| Tab/tài khoản | `TV_SET_TAB_ENABLED`, `TV_GET_MY_TAB_STATE`, `TV_UPDATE_SETTINGS`, `TV_GET_AUTH_STATE`, `TV_ACTIVATE_LICENSE_KEY`, `TV_SEAT_TAKEOVER` | Điều phối quyền và trạng thái |
| Cache | `TV_LOAD_CACHED_VIDEO`, `TV_MARK_VIDEO_CACHE_COMPLETE`, `TV_GET_CACHE_STATS`, `TV_DELETE_CACHE_ENTRY`, `TV_CLEAR_ALL_CACHE` | Khôi phục, thống kê và quản lý cache |
| Hủy/đồng bộ | `TV_ABORT_OP`, `TV_ABORT_TTS_OPS`, `TV_OFFSCREEN_KEEPALIVE`, `TV_OFFSCREEN_AUDIO_ENDED` | Hủy request và dọn dẹp trạng thái |

### Quản lý vòng đời và concurrency

Service worker là điểm điều phối trung tâm, có `createOpQueue()`, `inflightOps` chứa `AbortController` theo op ID và ánh xạ tới tab. Khi đổi video, tab hoặc bấm tắt, handler có thể hủy các tác vụ thuộc phạm vi cũ. Một tab được đánh dấu active enabled tại một thời điểm, có thể ghi nhớ tối đa 6 tab đã bật và suspend/resume khi người dùng chuyển tab. Tab state được lưu session và có cơ chế recovery local TTL 20 phút. Mã cũng dùng alarms phục vụ maintenance, keepalive của offscreen capture và kiểm tra thế hệ phiên (`sessionGen`/pipeline generation).

Nguồn `service-worker.js` dòng 175–180, 220–258, 752–1146, 3027–cuối tệp; `offscreen.js` dòng 760–cuối tệp; `controller.js` dòng 60–104 và 1834–2051.

## 12. Lưu trữ, cache và dữ liệu

| Kho / layer | Nội dung | Vòng đời |
|---|---|---|
| `chrome.storage.local` (`tv_live_settings_v1`) | Settings ngôn ngữ, dịch, TTS, UI, site allowlist, tùy chọn cache, key đã xử lý mã hóa | Giữ qua lần mở trình duyệt |
| Local auth/device/connector | `tv_live_auth_cache_v1`, `tv_live_device_meta_v1`, `tv_live_connector_state_v1`, trạng thái REA, BYOK | Xác thực và khởi động lại dịch vụ, tùy theo phiên và dữ liệu được lưu |
| `chrome.storage.session` | `tv_live_capture_state_v1`, `tv_live_enabled_tab_id_v1` | Trạng thái phiên capture, tab hiện tại |
| Recovery local | `tv_live_enabled_tabs_recover_v1` | Hỗ trợ phục hồi sau update/reload, TTL 20 phút |
| Cache tạm `tv-live-audio-v1` | Media bytes, AAC slice đưa qua offscreen | Dùng trong lúc xử lý, được xóa sau decode hoặc maintenance |
| Offscreen RAM | `decodedSamplesPool` map tối đa 4 sample, PCM mono 16k và thời lượng | LRU, giải phóng khi chuyển tab/video hoặc yêu cầu release |
| RAM coordinator | LRU 800 bản dịch và 200 TTS | Tồn tại trong vòng đời coordinator/service worker |
| Cache video bền vững `tv-live-video-store-v2` | Cue đã dịch dạng text và metadata, index `tv_live_saved_videos_index_v2` trong local storage | Default bật tự lưu, 150 MB, 40 video, TTL 14 ngày, eviction LRU/TTL |
| RAM controller | Cues đã commit, raw ASR cues, ranges, story profile, clips, tiến trình | Gắn với pipeline/video hiện tại |

`VideoCacheStore` chuẩn hóa video key theo ID (ví dụ `yt:<id>`, Bilibili BV/av và part, Douyin/TikTok item ID), sau đó ghép với target language và hậu tố cố định `text`. Metadata và coverage giúp phát hiện cache đầy đủ hoặc từng phần, tái xử lý vùng thiếu. **Bản 1.1.4 thực hiện cache bền vững text-only.** Trong `saveVideoBatch()` có lọc cue phải có bản dịch và xóa audio blobs legacy trên entry đang cập nhật. `loadVideoData()` trả `textOnlyCache: true`, `exactVoiceMatch: false` và `audioBatches: []`. Vì vậy, phát lại hoặc đổi giọng sẽ tổng hợp audio mới từ bản dịch lưu sẵn nếu cần, còn audio có thể được tái sử dụng từ cache RAM trong vòng đời đang chạy. Một số comment cũ và tham số `ttsPayload` trong background vẫn nhắc tới audio cache, nhưng hai phương thức save/load đã xác nhận chính sách text-only. Generic URL được lọc một số query tracking. Mã xử lý feed thiếu ID ổn định để giảm khả năng nhập nhầm nhiều video vào cùng cache entry. Các kết quả `fallback_source` bị loại khỏi thao tác lưu, đồng thời nhánh AI chặn lưu bản dịch dự phòng free vào cache AI.

Nguồn `video-store.js` dòng 10–110, 214–620, `cache.js`, `constants.js` dòng 16–24 và 455–461, `offscreen.js` dòng 340–348, `service-worker.js` dòng 2254–2311.

## 13. Các dịch vụ bên ngoài và dữ liệu qua mạng

### 13.1. API Selltool

Base mặc định `https://selltool.vn`. API client có nhánh riêng cho guest, account/extension session và server API key. Khi có API key thì một số tác vụ đi qua `/api/v1/*`. Với account, web-studio API dùng account/session token, cookie/CSRF tùy trường hợp, device, tab, channel và lease/seat. Guest dùng ticket và cơ chế proof-of-work (PoW) với guest ID.

| Endpoint | Mục đích | Dữ liệu chính có thể gửi / nhận |
|---|---|---|
| `/api/account/me`, `/api/csrf` | Xác thực account, CSRF | Thông tin phiên và trạng thái account |
| `/api/web-studio/ext-auth/license-key` | Kết nối bằng license key | Thông tin kích hoạt và token |
| `/api/web-studio/auto/bootstrap-meta`, `/api/v1/status`, `/api/v1/voices` | Bootstrap account, quota, catalog giọng | Khả năng dịch vụ, voice metadata |
| `/api/web-studio/auto/seat` | Acquire hoặc takeover seat | Tab/device/channel và lease |
| `/api/web-studio/guest/ticket` | Cấp ticket guest | Guest ID, challenge/PoW proof, token |
| `/api/web-studio/guest/probe` | Server media resolver | URL nguồn và ứng viên media/range |
| `/api/web-studio/guest/media-range` | Media proxy khi được cấp signed URL | Range audio/video cần đọc |
| `/api/web-studio/guest/asr`, `/api/web-studio/auto/asr`, `/api/v1/asr` | Nhận dạng giọng nói | Audio base64 WAV/Ogg, language, title hint, source URL, tùy chọn; nhận transcript và timestamp |
| `/api/web-studio/auto/gemini`, `/api/v1/llm` | Dịch AI/server | Cue text, ngôn ngữ, style, context/story profile, speaker metadata tùy mode |
| `/api/web-studio/auto/tts`, `/api/v1/tts` | Tổng hợp giọng | Text/batch lines, voice ID, engine, target/align language, speed; nhận audio và có thể có alignment |
| `/api/web-studio/auto/voice-preview`, `/api/v1/voices/<id>/preview` | Nghe thử và đường synth tùy giọng | Voice ID, text thử hoặc cần tổng hợp |
| `/api/web-studio/<service>/rea/challenge`, `/api/web-studio/<service>/rea/attest` | Kiểm tra toàn vẹn extension (REA) | Phiên bản, khóa công khai tạm, file digest/root, challenge và proof mã hóa |

Client có media failover bases, refresh guest token, retry HTTP 429 theo pacing và retry một số gateway errors. Có nhánh xử lý seat conflict, hết quota và tài khoản chưa xác thực. Đây là contract nhìn thấy từ client, tên endpoint như `/gemini` chưa đủ để xác định model hay nhà cung cấp chạy bên trong Selltool.

### 13.2. Các hệ thống khác

| Hệ thống / domain quan sát trong mã | Loại dữ liệu đi qua | Điều kiện |
|---|---|---|
| Website video và CDN | URL media, bytes media, range request, phụ đề, request headers/credentials theo kiểm tra của extension | Khi dò/tải nguồn |
| Google `translate.googleapis.com`, `clients5.google.com`, `translate.google.com` | Text dịch/TTS, cặp ngôn ngữ, audio trả về | Chọn engine hoặc fallback Google |
| Microsoft `edge.microsoft.com`, `www.bing.com`, `speech.platform.bing.com`, `api.msedgeservices.com` | Text dịch/SSML, giọng đọc, audio trả về, token web | Chế độ Edge/Bing hoặc fallback |
| `translate.yandex.net`, `api.mymemory.translated.net` | Text cần dịch và ngôn ngữ | Chọn engine hoặc fallback tương ứng |
| OpenRouter, Gemini, OpenAI, Anthropic, DeepSeek, DashScope, Groq, Cerebras, SiliconFlow, xAI | Prompt, lời thoại, context và BYOK authentication | Dùng BYOK provider được cấu hình |
| `clients2.google.com/service/update2/crx` | Kiểm tra cập nhật extension | URL cập nhật trong manifest |

**Ý nghĩa quyền riêng tư.** Việc chạy một phần pipeline trong Brave vẫn có thể gửi nội dung video ra mạng tùy nhánh. Nếu phụ đề có sẵn, dịch/TTS có thể gửi văn bản. Nếu dùng ASR, audio slice/chunk cùng URL/tiêu đề có thể gửi tới Selltool. Nếu dùng Tab Capture, nguồn thu là audio toàn tab đang được capture. Chrome Translator on-device nếu thực sự khả dụng có thể xử lý bước dịch cục bộ. Mức độ lưu giữ dữ liệu hay sử dụng vào huấn luyện ở server chưa thể kết luận từ code cài đặt.

Nguồn `selltool-api.js` dòng 369–450, 492–917, 948–1446, `rea-security.js` dòng 345–cuối tệp và các module `adapters/translators`, `adapters/tts`.

## 14. Quyền trình duyệt và bảo mật

| Quyền manifest | Extension sử dụng cho |
|---|---|
| `storage` | Cấu hình, cache index, account, trạng thái phiên |
| `tabs` | Nhận diện tab/URL, theo dõi activation/navigation, giao tiếp với content |
| `activeTab` | Truy cập tab người dùng vừa kích hoạt extension |
| `tabCapture` | Capture audio tab khi được kích hoạt và có quyền |
| `offscreen` | Tạo document ẩn để xử lý/phát audio và Web Audio |
| `alarms` | Công việc định kỳ refresh/maintenance |
| `declarativeNetRequest` | Rule header phục vụ tải media, trường hợp Edge TTS; có cơ chế rule tạm với referer cho VOD |
| `scripting` | Đăng ký/chèn content script theo website |
| `host_permissions` | Bao phủ `https://*/*`, `http://*/*` và các domain Selltool. Phạm vi kỹ thuật rộng để đọc CDN và gọi nhiều provider. |
| `web_accessible_resources` | Chỉ khai báo `icons/*.png` cho website HTTP(S) |

| Cơ chế bảo vệ quan sát được | Cách triển khai | Nhận xét kiến trúc |
|---|---|---|
| Allowlist | Website preset và custom domain. Main hook + loader có gate và service worker đăng ký script theo match pattern. | Giảm kích hoạt trên website không liên quan. Các host permission được cấp vẫn rộng. |
| Ranh giới origin | `event.source === window`, kiểm tra origin/tag cho postMessage, phân biệt extension UI sender với content sender. | MAIN world chia sẻ với website, nên dữ liệu đi từ trang phải được xem là dữ liệu không tin cậy. |
| Bảo vệ cài đặt nhạy cảm | `stripSecretsFromSettings()`, `stripPrivilegedPatchKeys()`, chỉ cho sender có đặc quyền thay server/key. | Giảm việc phát token/key tới content qua cấu hình IPC. |
| Server base pinning | Ép HTTPS Selltool và subdomain hợp lệ đối với `serverBase`, tách BYOK provider riêng. | Giảm khả năng gửi account token tới host tùy ý. |
| Media URL validation | Chỉ HTTP(S), từ chối userinfo, chặn API Selltool được đưa vào media fetch, kiểm tra private/loopback hostname, kiểm tra proxy URL và credential theo same-site/known CDN. | Giảm SSRF và gửi credentials tới sai đích. Đây là kiểm tra mã client, chưa được kiểm thử bảo mật chuyên sâu. |
| Key vault | AES-GCM 256, IV ngẫu nhiên, PBKDF2 SHA-256 60.000 vòng từ runtime extension ID và salt cài đặt. | Bảo vệ dữ liệu key lưu trữ trước việc đọc trực tiếp bản mã. Extension ID công khai và salt lưu cục bộ, do đó khả năng bảo vệ trước đối tượng đã có toàn quyền đọc profile là giới hạn. |
| REA attestation | Digest SHA-256 các tệp, root digest chuẩn hóa, challenge-response, kiểm tra chữ ký Ed25519 với public key được pin, ECDH P-256, suy ra AES-GCM key, gửi proof và nhận verdict/token. | Cơ chế xác thực toàn vẹn bản extension với server. Có trạng thái tamper lock và refresh. Hiệu lực cưỡng chế cuối cùng phụ thuộc logic trên server. |
| Guest access | Ticket và PoW, guest ID, serialize ASR và retry theo rate limit. | Hạn chế lạm dụng tài nguyên theo cách client và server phối hợp. |
| Seat/lease | ID thiết bị và tab, connector/auth token, acquire/takeover seat. | Quản lý phiên tài khoản và giới hạn sử dụng dịch vụ. |

Nguồn `manifest.json`, `security-guards.js` dòng 148–310, `key-vault.js` dòng 1–138, `rea-security.js` dòng 143–305 và 345–cuối tệp, `selltool-api.js`, `service-worker.js` dòng 511–589 và các handler IPC.

## 15. Đặc điểm hiệu năng, khả năng mở rộng và giới hạn

| Khía cạnh | Quan sát trong kiến trúc | Yếu tố ảnh hưởng |
|---|---|---|
| Thời gian bắt đầu | Lấy CC có thể bỏ qua ASR. VOD tải trước có startup buffering rồi mở khi đủ cue/audio. Live chờ câu đủ dài và các API trả kết quả. | Video dài, tốc độ tải, server, ngôn ngữ, cache, voice |
| Băng thông | MP4 range, audio-only AAC, silence compaction, Ogg Opus và lookahead giảm dữ liệu đưa vào ASR. Full decode vẫn có thể tải media lớn. | Tính rangeable, HLS/codec, link CDN, bitrate và duration |
| RAM | PCM mono 16k cần khoảng 64 kB/s khi lưu Float32, xấp xỉ 3,84 MB/phút. Ví dụ 30 phút PCM khoảng 115 MB, chưa tính buffer/code/audio khác. LRU sample và giới hạn decode giảm áp lực. | Số sample, thời lượng, nhiều frame, audio cache |
| Độ ổn định | Nhiều adapter, failover provider, split-recovery, kiểm tra identity/generation, abort, cache partial. | Website đổi player/API, URL có chữ ký hết hạn, rate limit, lỗi mạng |
| Khả năng mở rộng website | Registry cho phép bổ sung descriptor adapter và dùng lại pipeline. | Website khác biệt mạnh có thể vẫn cần hook/adapter riêng. |
| Khả năng mở rộng engine | Coordinator và provider adapter chia rõ API, cho phép thêm bộ dịch/voice. | Chuẩn response, mapping cue, giới hạn batch, quyền và xác thực |
| Đồng bộ | Lập lịch theo `currentTime`, căn clip và tốc độ phát, tránh câu chồng nhau, cache coverage. | Dịch dài hơn bản gốc, seek nhanh, playback speed và voice synthesis latency |
| Phụ thuộc browser | MV3 service worker có thể dừng khi idle. Sử dụng session storage, offscreen và keepalive để quản lý vòng đời. | Phiên bản Brave/Chromium, quyền capture, khả năng hỗ trợ WebCodecs và Chrome Translator |
| Phụ thuộc dịch vụ | ASR ở Selltool, web translator/TTS ở nhiều provider, BYOK ở API riêng. | Server quota, availability, API behavior và thay đổi endpoint của bên thứ ba |
| Phức tạp bảo trì | Controller hơn 5.000 dòng ở lớp chính, service worker khoảng 3.900 dòng, nhiều nhánh trạng thái và lỗi. | Các thay đổi đồng thời về provider, cache, tab, VOD/live có thể ảnh hưởng nhiều cơ chế liên quan. |

### Các lỗi hệ thống đã dự liệu trong mã

| Tình huống | Hành vi dự kiến theo code |
|---|---|
| Video có phụ đề và audio nguồn không tải được | Ưu tiên hoặc quay về nhánh caption nếu adapter có thể đọc. |
| Mất CDN/direct URL | Thử candidate khác, server probe/range khi được phép, hoặc thu âm live. |
| Video không có lời nói | Bỏ qua slice im lặng và mở phát nếu video toàn khoảng lặng. |
| ASR timeout | Chia slice và thử lại, giữ phần có kết quả, ghi warning/metric. |
| Dịch server/free provider lỗi | Health-aware fallback theo chế độ, backfill các câu chưa dịch, có thể trả text gốc cuối cùng. |
| Tổng hợp voice lỗi | Retry/fallback provider, giữ cố định giọng fallback theo phiên, có nhánh giảm cấp hoặc subtitle-only. |
| Người dùng seek hoặc đổi video nhanh | Hủy công việc không còn hợp lệ, cập nhật timeline và buffer gần điểm phát mới. |
| Worker bị dừng, extension reload | Khôi phục state tab bằng storage, tự tạo offscreen khi cần; cache bền vững tồn tại qua phiên. |
| Tài khoản/seat/quota có vấn đề | Báo lỗi trạng thái, yêu cầu xác thực hoặc takeover khi thích hợp, fallback trong các trường hợp code cho phép. |

## 16. Kết luận kiến trúc

TransVideo có thể được mô hình hóa như một hệ thống gồm **thu thập lời thoại → chuẩn hóa → nhận dạng nếu cần → dịch → tạo giọng → lập lịch và phát đồng bộ**. Các adapter đầu vào tách biệt nhiều loại website, trong khi phần lớn pipeline phía sau dùng chung các cue có timestamp. Service worker là trung tâm điều phối I/O, account, provider và trạng thái, content controller chịu trách nhiệm trải nghiệm và đồng bộ, offscreen chịu trách nhiệm xử lý tín hiệu và phát audio.

| Thành phần quan trọng nhất | Nếu thiếu thành phần này |
|---|---|
| Page hook + AdapterRegistry | Khó tìm nguồn phụ đề/audio đúng video, giảm số website hỗ trợ |
| Cloud ASR + DSP phía client | Không thể tạo transcript từ các video thiếu CC theo pipeline hiện tại |
| TranslatorCoordinator | Mất khả năng lựa chọn/dự phòng engine và giữ ngữ cảnh lời thoại |
| TtsCoordinator | Mất orchestration tạo voice, retry, batch, alignment và cache TTS |
| ChunkScheduler + VideoSync + DubbingPlayer | Video, phụ đề và âm đọc khó theo cùng timeline, seek và buffer khó quản lý |
| VideoCacheStore | Replay phải xử lý lại nhiều đoạn, tăng độ trễ và lượng API request |
| SelltoolApiClient và offscreen | Mất phần tích hợp cloud hoặc các khả năng xử lý âm thanh của browser runtime |

**Độ chắc chắn của kết quả.** Kiến trúc client, tên module, entry point, API được gọi, tham số và logic dự phòng trong báo cáo được xác nhận tĩnh qua bản cài 1.1.4. Kiến trúc bên trong hạ tầng máy chủ, model ASR/LLM/TTS thực tế, mức dùng quota, độ trễ và khả năng tương thích từng website cần quan sát khi chạy hoặc có tài liệu backend để xác nhận.

## 17. Tài liệu và truy vết mã nguồn

Thư mục gốc đã kiểm tra trên máy:

```text
C:\Users\hadmh\AppData\Local\BraveSoftware\Brave-Browser\User Data\Default\Extensions\aofdelmbkdeegjindlaacklmgjlenedm\1.1.4_0
```

Các tệp trọng yếu có thể mở trực tiếp trong gói cài đặt:

- [manifest.json](<C:/Users/hadmh/AppData/Local/BraveSoftware/Brave-Browser/User Data/Default/Extensions/aofdelmbkdeegjindlaacklmgjlenedm/1.1.4_0/manifest.json>) — quyền, entry point và metadata.
- [service-worker.js](<C:/Users/hadmh/AppData/Local/BraveSoftware/Brave-Browser/User Data/Default/Extensions/aofdelmbkdeegjindlaacklmgjlenedm/1.1.4_0/src/background/service-worker.js:3027>) — router IPC và điều phối.
- [controller.js](<C:/Users/hadmh/AppData/Local/BraveSoftware/Brave-Browser/User Data/Default/Extensions/aofdelmbkdeegjindlaacklmgjlenedm/1.1.4_0/src/content/controller.js:2785>) — `activatePipeline()`.
- [page-hook.js](<C:/Users/hadmh/AppData/Local/BraveSoftware/Brave-Browser/User Data/Default/Extensions/aofdelmbkdeegjindlaacklmgjlenedm/1.1.4_0/src/content/page-hook.js:1910>) — `installHooksOnce()`.
- [offscreen.js](<C:/Users/hadmh/AppData/Local/BraveSoftware/Brave-Browser/User Data/Default/Extensions/aofdelmbkdeegjindlaacklmgjlenedm/1.1.4_0/src/offscreen/offscreen.js:595>) — `startLiveCapture()`.
- [adapters/translators/index.js](<C:/Users/hadmh/AppData/Local/BraveSoftware/Brave-Browser/User Data/Default/Extensions/aofdelmbkdeegjindlaacklmgjlenedm/1.1.4_0/src/adapters/translators/index.js:212>) — `translateCues()`.
- [adapters/tts/index.js](<C:/Users/hadmh/AppData/Local/BraveSoftware/Brave-Browser/User Data/Default/Extensions/aofdelmbkdeegjindlaacklmgjlenedm/1.1.4_0/src/adapters/tts/index.js:952>) — `synthesizeCues()`.
- [dubbing-player.js](<C:/Users/hadmh/AppData/Local/BraveSoftware/Brave-Browser/User Data/Default/Extensions/aofdelmbkdeegjindlaacklmgjlenedm/1.1.4_0/src/content/dubbing-player.js:916>) — `tick()`.
- [selltool-api.js](<C:/Users/hadmh/AppData/Local/BraveSoftware/Brave-Browser/User Data/Default/Extensions/aofdelmbkdeegjindlaacklmgjlenedm/1.1.4_0/src/core/selltool-api.js:1070>) — `runCloudASR()`.
- [video-store.js](<C:/Users/hadmh/AppData/Local/BraveSoftware/Brave-Browser/User Data/Default/Extensions/aofdelmbkdeegjindlaacklmgjlenedm/1.1.4_0/src/core/video-store.js:214>) — `VideoCacheStore`.

Đối chiếu nền tảng Chromium:

- [Chrome scripting API](https://developer.chrome.com/docs/extensions/reference/api/scripting).
- [Chrome tabCapture API](https://developer.chrome.com/docs/extensions/reference/api/tabCapture).
- [Audio recording and screen capture](https://developer.chrome.com/docs/extensions/how-to/web-platform/screen-capture).
- [Extension service worker lifecycle](https://developer.chrome.com/docs/extensions/develop/concepts/service-workers/lifecycle).

Đồ thị mã nguồn được tạo dưới project `transvideo-brave-1.1.4` trong Codebase Memory MCP, cho phép tra cứu các hàm/lớp, gọi qua `trace_path` và mở snippet trực tiếp khi khảo sát sâu hơn.
