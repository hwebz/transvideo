# Nghiên cứu đồng bộ VOD trên các website sử dụng custom player

**Ngày khảo sát** — 23/12/2026  
**Phiên bản cơ sở** — TransVideo Core Live v0.3.0 đã freeze tại thư mục releases/TransVideo-Core-Live-v0.3.0.

## 1. Kết luận và phạm vi

Motphim là một ứng viên khả thi để tiếp tục tích hợp đồng bộ VOD. Trong mẫu player quan sát được, video là HTML5 nằm ở document chính, sử dụng JWPlayer kết hợp HLS.js, với playlist HLS VOD có thời gian hữu hạn, seek được toàn bộ phim và tiếp tục nạp dữ liệu khi đang tạm dừng. Kiến trúc core hiện tại đã có bộ đọc audio theo khoảng thời gian và bộ lập lịch subtitle/voice, nên có thể tái sử dụng các thành phần đó.

AnimeVietsub sử dụng một cấu trúc khác. Trang chính có thư viện JWPlayer, nhưng player được nhúng trong iframe ngoài origin. Các yêu cầu tới iframe mẫu bị HTTP 403 hoặc trình duyệt từ chối response trong phiên khảo sát. Cần xác nhận video, protocol và player clock trong một frame mà người dùng có thể truy cập bình thường, trước khi quyết định adapter.

Nghiên cứu quan sát các trang công khai và metadata của request do player tạo trong quá trình phát bình thường. Dữ liệu thu thập gồm loại playlist, số segment, codec/container ở mức metadata, thời lượng, khoảng thời gian seekable/buffered, tình trạng frame và HTTP status. URL media có chữ ký, token, cookie, nội dung phim và khóa giải mã không được lưu. Thử nghiệm đọc trước và giải mã audio được thực hiện trên fixture tổng hợp thuộc quyền kiểm soát của dự án.

## 2. Bản release đã lưu và freeze

| Hạng mục | Vị trí |
|---|---|
| Snapshot độc lập | [TransVideo-Core-Live-v0.3.0](releases/TransVideo-Core-Live-v0.3.0) |
| Extension unpacked | [dist/extension trong bản freeze](releases/TransVideo-Core-Live-v0.3.0/dist/extension) |
| Archive | [TransVideo-Core-Live-v0.3.0.zip](releases/TransVideo-Core-Live-v0.3.0.zip) |
| SHA-256 archive | [Checksum](releases/TransVideo-Core-Live-v0.3.0.zip.sha256) |
| Hướng dẫn phục hồi | [FROZEN.md](releases/TransVideo-Core-Live-v0.3.0/FROZEN.md) |

Snapshot gồm 145 tệp, có mã nguồn core, extension, Node adapters, media bridge, test, lockfile, cấu hình build và artifact đã biên dịch. Archive có dung lượng khoảng 2,09 MB (2.093.948 byte). Mỗi tệp đã được xác minh checksum; build unpacked trong snapshot khớp byte với build hoạt động ban đầu. Archive đã qua kiểm tra integrity và đối chiếu SHA-256 từng tệp với snapshot.

SHA-256 của archive là `55992c90ab99ffb04bb4c08cb694c2dfa4cc48c8a87768c26e48a48b985fb547`.

Các tệp snapshot, ZIP và checksum được đặt thuộc tính read-only. Credentials và file .env không nằm trong bản lưu. Khi khôi phục, nên copy hoặc giải nén vào thư mục làm việc riêng. Các dependency ngoài dự án như FFmpeg, yt-dlp và dịch vụ 9router cần được cung cấp theo hướng dẫn release.

## 3. Kết quả quan sát website thực tế

### Motphim

Mẫu trang xem phim công khai được khảo sát là [Câu Chuyện Không Ai Biết, tập 01](https://motphimt.com/xem-phim/cau-chuyen-khong-ai-biet/tap-01-sv-0/).

| Hạng mục | Quan sát |
|---|---|
| Document | HTTP 200 |
| Player | JWPlayer 8.9.3, HLS.js, tích hợp thư viện P2P loader |
| Vị trí video | HTMLVideoElement nằm trong document chính |
| Nguồn visible player | currentSrc dạng blob, phù hợp với Media Source Extensions |
| Thời lượng | 2.694,666 giây, khoảng 44 phút 54,7 giây |
| Seekable | 0–2.694,666 giây, toàn bộ timeline của mẫu |
| Network | HLS master playlist, HLS media playlist, MPEG-TS segments được player tải bình thường |
| Playlist type | VOD, có EXT-X-ENDLIST |
| Số lượng segment | 674 |
| Tổng thời gian segment | 2.694,666 giây, khớp duration của player |
| Target duration | 7 giây; segment quan sát dao động 0,7–7,2 giây |
| Discontinuity | 14 dấu EXT-X-DISCONTINUITY |
| Audio rendition riêng | 0 khai báo trong master playlist quan sát |
| Subtitle track | 0 TextTrack tại thời điểm khảo sát; 0 rendition subtitle khai báo trong manifest quan sát |
| DRM | MediaKeys = null; media playlist khai báo phương thức NONE. Đây là kết quả đối với nguồn cụ thể đã quan sát |

#### Kiểm tra khả năng nạp trước khi pause

| Thời điểm | Player currentTime | Trạng thái | Khoảng media đã buffer |
|---|---:|---|---|
| Bắt đầu quan sát | 0,100 s | Paused | 0,023–7,223 s |
| Sau khoảng 2,5 giây thực | 0,100 s | Paused | 0,023–204,591 s |

Độ dài phần media đã buffer tăng thêm 197,368 giây dù currentTime của video đứng yên. Điều này xác nhận player thực hiện download trước độc lập với playback. Trong một lần chạy bình thường khác, khi video chạy đến 6,278 giây, buffer đã tới 253,260 giây.

Đây là dữ liệu thuận lợi cho prefetch VOD. Buffer do website quản lý chứa media phục vụ player; adapter vẫn cần truy xuất phần audio được phép đọc, demux/giải mã và lập timeline cho STT. Khi không có rendition audio-only, segment có thể chứa cả hình lẫn âm thanh, và adapter chỉ giữ phần audio sau khi đọc dữ liệu được phép. Vietsub có thể được cung cấp dưới hình thức khác với HTML TextTrack, vì vậy cần xác minh ngôn ngữ audio và phụ đề trên từng server.

[Quan sát player](output/custom-player-research/player-runtime.json) · [Metadata playlist và kiểm tra pause](output/custom-player-research/motphim-manifest-metadata.json).

### AnimeVietsub

Hai mẫu của Dragon Ball Super: Beerus và một trang chi tiết của Thôn Phệ Tinh Không đã được khảo sát trong profile Brave riêng, qua đường dẫn công khai thông thường của website.

| Hạng mục | Quan sát |
|---|---|
| Tập 11 | Trang xem HTTP 200, có JWPlayer và một iframe ngoài origin |
| Tập 10 | Document HTTP 403, còn một phần layout player và server trong DOM |
| Player top-level | Có thư viện JWPlayer nhưng không có HTMLVideoElement trong document chính |
| Frame con | Tại thời điểm khảo sát, iframe nguồn ngoài origin không tải được, trả HTTP 403 / ERR_BLOCKED_BY_RESPONSE |
| HLS, DASH, MP4 | Chưa quan sát được media request của player |
| Timeline và buffer | Chưa đo được vì frame player không khả dụng |
| Mẫu phim khác | Trang chi tiết Thôn Phệ Tinh Không trả HTTP 403 |

Hướng tích hợp ở đây là một frame adapter. Sau khi người dùng mở được player bình thường và cấp quyền phù hợp cho extension, xác định frame chứa video, truy xuất clock, track và nguồn media được phép. Sau đó chọn adapter theo protocol thực tế quan sát được. Trạng thái HTTP 403 là rào cản truy cập trong lần khảo sát, vì vậy chưa thể xác nhận AnimeVietsub có endpoint audio VOD truy cập được.

[Quan sát tập 11](output/custom-player-research/player-observation.json) · [Quan sát tập 10](output/custom-player-research/player-runtime.json) · [Mẫu phim khác](output/custom-player-research/animevietsub-other-title.json).

## 4. Vì sao custom player vẫn có thể đồng bộ?

Một custom player như JWPlayer thường điều phối một HTMLMediaElement phía dưới. Media element có currentTime, duration, playbackRate, seeking, pause/play, seekable và buffered. Có thể dùng các giá trị này làm clock và trạng thái phát cho bộ đồng bộ hiện tại. requestVideoFrameCallback cung cấp timestamp frame khi cần theo dõi thời điểm hiển thị chi tiết hơn. [HTMLMediaElement.currentTime](https://developer.mozilla.org/en-US/docs/Web/API/HTMLMediaElement/currentTime), [requestVideoFrameCallback](https://developer.mozilla.org/en-US/docs/Web/API/HTMLVideoElement/requestVideoFrameCallback).

Khi sử dụng MSE, player tải media theo nhiều segment, đưa chúng vào SourceBuffer và trình duyệt trình chiếu qua media element. URL blob là tham chiếu của media đang được quản lý, còn buffered chỉ mô tả các khoảng thời gian đã có dữ liệu. Nguồn audio phục vụ STT phải được lấy từ caption, manifest/segment được phép truy cập hoặc giao diện media được hỗ trợ. [Media Source Extensions](https://developer.mozilla.org/en-US/docs/Web/API/Media_Source_Extensions_API), [SourceBuffer](https://developer.mozilla.org/en-US/docs/Web/API/SourceBuffer).

### Đánh giá từng nhóm nguồn

| Nhóm nguồn | Prefetch VOD | Cách tích hợp hợp lý |
|---|---|---|
| HTML5 MP4/M4A trực tiếp | Có nếu nguồn hỗ trợ truy cập | FFmpeg demux và đọc khoảng audio bằng HTTP Range hoặc nguồn file |
| HLS VOD | Có nếu playlist và segment được phép truy cập | Lập index thời gian của segment, chọn audio rendition nếu có, đọc theo phạm vi |
| DASH VOD | Có với MPD/rendition hữu hạn được phép đọc | Tạo index từ timeline segment và audio adaptation set |
| MSE/blob với manifest phía sau | Có khi nguồn media thực sự khả dụng | Dùng thông tin manifest của player, đồng bộ với time ranges |
| Custom iframe player | Có thể | Tìm frame đang playback, adapter player và source cùng frame/session |
| Caption track đầy đủ | Có | Ưu tiên transcript có timestamps, bỏ qua STT |
| Subtitle đã gắn cứng trong hình | Cần phương án nguồn khác | Nhận dạng audio; OCR subtitle có thể là một adapter riêng sau này |
| Luồng được bảo vệ bằng DRM | Phụ thuộc giao diện được cấp quyền | Sử dụng transcript, API của nhà cung cấp hoặc chế độ phát được hỗ trợ |
| Live stream/DVR | Tùy độ dài DVR hoặc nguồn phát trễ | Đồng bộ VOD với khoảng thời gian có sẵn; live thu âm có latency tự nhiên |

HTTP Range cho phép tải một phần tài nguyên. HLS cung cấp manifest, media segment và thông tin thời lượng; DASH cung cấp mô hình phân đoạn tương tự theo MPD. EME mô tả các giao diện phát nội dung được bảo vệ. [HTTP Range requests](https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/Range_requests), [RFC 8216 HLS](https://datatracker.ietf.org/doc/html/rfc8216), [Encrypted Media Extensions](https://developer.mozilla.org/en-US/docs/Web/API/Encrypted_Media_Extensions_API).

## 5. Đối chiếu với core hiện tại

| Thành phần v0.3.0 | Khả năng tái sử dụng | Phần cần mở rộng |
|---|---|---|
| VodSession và window scheduling | Tái sử dụng | Nguồn đọc audio interval phải nhận MP4/HLS/DASH VOD |
| Coherent dialogue, contextual LLM, subtitle và TTS | Tái sử dụng | Bổ sung nguồn subtitle/audio track đúng ngôn ngữ |
| PlaybackSynchronizer | Tái sử dụng | Player clock cần gửi từ frame thực sự chứa media |
| Buffer gate và pause/resume/seek | Tái sử dụng | Gắn điều khiển với player và frame đã chọn |
| FFmpeg Node media adapter | Đã hỗ trợ file, MP4 Range và HLS | Adapter website cần cung cấp nguồn media được phép đọc, quản lý track và biến đổi timestamp |
| Browser discoverVideo | Đã hỗ trợ HTML5 video và YouTube metadata | Hiện truy vấn video trong document chính, vì vậy cần dò frame con, Shadow DOM khi hợp lệ và các provider metadata khác |
| Browser directAudio | Giải mã audio từ URL hữu hạn, có giới hạn kích thước tải | Cần đọc theo segment/range cho phim dài và nguồn HLS/DASH |
| Local media bridge | Đang giải quyết public YouTube | Cần giao diện mở VOD nguồn media chung, với phạm vi truy cập phù hợp |

Tham chiếu mã nguồn snapshot gồm [browser source adapter](releases/TransVideo-Core-Live-v0.3.0/extension/src/vod-source.ts), [background coordinator](releases/TransVideo-Core-Live-v0.3.0/extension/src/background.ts), [core engine](releases/TransVideo-Core-Live-v0.3.0/src/core/engine.ts), [timeline synchronization](releases/TransVideo-Core-Live-v0.3.0/src/core/timeline.ts) và [FFmpeg media adapter](releases/TransVideo-Core-Live-v0.3.0/src/node/media.ts).

## 6. Thử nghiệm kỹ thuật trên custom player tổng hợp

Để kiểm tra khả năng đọc trước audio bằng core hiện tại, tạo video tổng hợp 16 giây, với tín hiệu 440 Hz trong 8 giây đầu và 880 Hz trong 8 giây sau. Hình được hiển thị bằng MSE trong iframe có origin riêng (khác port), còn nguồn dữ liệu audio-range là bản HLS VOD của cùng video tổng hợp.

| Phép đo | Kết quả |
|---|---|
| Parent document truy cập trực tiếp video | Không có video trong parent; iframe khác origin |
| Nguồn media player | blob:, duration 16,021406 s, seekable toàn timeline |
| Đọc HLS audio 0,5–2,5 s | 32.000 samples PCM 16 kHz, tone 440 Hz |
| Đọc HLS audio tương lai 12–15 s | 48.000 samples PCM 16 kHz, tone 880 Hz |
| Đọc qua biên 7,5–8,5 s | Tone trước biên 440 Hz, sau biên 880 Hz |
| Thời gian đọc ba interval | 307 ms, nguồn local fixture, không gồm STT/LLM/TTS |
| Player sau prefetch | currentTime vẫn 0, paused |
| Seek player tới 12,05 s | Đọc lại currentTime = 12,05 s |
| Core chọn cue | Cue 12–15 s |
| Core voice playback offset | Khoảng 50 ms vào clip tương ứng với seek 12,05 s |

Thử nghiệm đã pass bằng FFmpeg adapter và PlaybackSynchronizer trong bản freeze v0.3.0. Phép đo offset được ghi nhận qua playback port kiểm thử. Đây là phép chứng minh khả năng đọc trước và đồng bộ clock trên media/iframe tổng hợp; luồng AI và extension multi-site hoàn chỉnh cần được triển khai và benchmark riêng.

[JSON đo kiểm thử](output/custom-player-research/synthetic-custom-player-evaluation.json).

## 7. Kiến trúc đề xuất cho phiên bản kế tiếp

~~~mermaid
flowchart TB
    A[Active tab] --> B[Dò frame và HTML5 player]
    B --> C[Player adapter]
    B --> D[Media discovery]
    D --> E[Caption track]
    D --> F[MP4 hoặc HLS hoặc DASH]
    F --> G[Media source adapter / local bridge]
    G --> H[Audio PCM + source timestamps]
    H --> I[STT]
    E --> J[Context-aware translation]
    I --> J
    J --> K[TTS + decode]
    J --> L[Rolling cue buffer]
    K --> L
    C --> M[Player clock]
    L --> N[PlaybackSynchronizer và buffer gate]
    M --> N
    N --> C
    N --> O[Subtitle và voice]
~~~

### Layer 1 — Player và frame adapter

Tìm video đang thực sự được xem, ưu tiên vị trí hiển thị và trạng thái playback. Khi video ở iframe, extension cần quyền phù hợp với origin cha và frame chứa player, thực thi content script tại đúng frame và gắn phiên với tabId, frameId và documentId. Có thể dùng API player hợp lệ khi nó được cung cấp, với HTMLMediaElement làm cơ chế đồng bộ chung. [Chrome content scripts](https://developer.chrome.com/docs/extensions/develop/concepts/content-scripts), [Chrome scripting](https://developer.chrome.com/docs/extensions/reference/api/scripting).

Nhận các event play, pause, seeking, seeked, ratechange, ended, nguồn media thay đổi, đổi tập và đổi server. Gửi player clock về controller và hủy các tác vụ cũ theo generation khi thay đổi nguồn. Overlay cần đặt trong frame video hoặc phối hợp với parent để giữ đúng vị trí và fullscreen.

### Layer 2 — Media discovery và source registry

Ưu tiên caption đầy đủ. Tiếp theo là audio rendition hoặc media URL do player cung cấp trong luồng truy cập hợp lệ. Các adapter nhận dạng MP4/Range, HLS VOD, DASH VOD và nguồn khác theo khả năng thực tế. Có thể quan sát metadata của request thông thường để phân loại playlist, nhưng không cần lưu token hay cookie vào log. Chrome extension cần quyền host phù hợp cho trang, frame và nguồn mạng. [Chrome permissions](https://developer.chrome.com/docs/extensions/develop/concepts/declare-permissions), [Chrome network requests](https://developer.chrome.com/docs/extensions/develop/concepts/network-requests), [Chrome webRequest](https://developer.chrome.com/docs/extensions/reference/api/webRequest).

Chọn cùng phiên bản phim, tập, server, rendition và audio language mà player đang sử dụng. Nếu nguồn bị từ chối truy cập, xử lý trạng thái không khả dụng, cho phép nguồn hợp lệ khác mà website cung cấp hoặc chế độ live rõ ràng.

### Layer 3 — Prefetch audio theo phạm vi thời gian

Với HLS VOD, sử dụng playlist đầy đủ để tạo index segment theo EXTINF, chú ý EXT-X-DISCONTINUITY và presentation timestamps. Với MP4/Range, decoder/demuxer ánh xạ mốc thời gian tới sample audio; với DASH dùng SegmentTimeline và presentation time offset nếu có. Mục tiêu là đọc khoảng audio tương ứng 8–14 giây đầu rồi tiếp tục nạp trước khoảng 45 giây như core hiện tại, không cần giải mã hình ảnh cho STT. Nếu media multiplex audio và video, cần đọc segment muxed rồi tách audio.

Chỉ số duration của nguồn phải được đối chiếu với duration của player. Motphim quan sát có 14 discontinuity, nên cần xác minh mapping giữa presentation timestamps và player time tại các điểm đó. Media timeline có thể khác nhau khi đổi server, quảng cáo, intro hoặc track. Adapter cần phân biệt vùng audio đã đọc thành công với vùng còn thiếu, bao gồm khoảng lặng thật.

### Layer 4 — Core đồng bộ và context

Dùng lại VodSession, coherentDialogue, bộ điều phối ASR/LLM/TTS và PlaybackSynchronizer. Trước khi nhả playback gate, đảm bảo có bản dịch và clip voice trong vùng dự kiến phát liền mạch. Khi video được tua, ưu tiên audio tại vị trí mới, dừng voice lỗi thời, chuẩn bị buffer mới và khởi động playback tại đúng offset. Nếu nguồn không có tương lai để đọc, chế độ live vẫn có giới hạn latency của capture.

## 8. Thứ tự triển khai đề xuất

| Giai đoạn | Mục tiêu | Điều kiện nghiệm thu |
|---|---|---|
| 1 | Generic HTML5 player adapter và frame discovery | Chọn đúng video trong document chính hoặc iframe được phép, giữ clock qua pause/seek/đổi tốc độ |
| 2 | HLS VOD source adapter / media bridge mở rộng | Đọc đúng interval PCM từ nguồn được phép, duration phù hợp, xử lý discontinuity và audio track |
| 3 | Kiểm thử Motphim hoặc HLS VOD được cấp quyền | Subtitle/voice vào đúng timeline, prefetch khi video pause, xử lý đổi tập/server |
| 4 | Kiểm thử iframe player tương tự AnimeVietsub | Tìm được clock trong frame khả dụng, xác định được caption/protocol hợp lệ và xử lý đổi iframe |
| 5 | MP4 Range, DASH và các website khác | Mở rộng protocol/adapters theo cùng hợp đồng VodSource và Player adapter |

Các chỉ số cần đo tiếp gồm startup time, số giây audio/voice sẵn sàng, thời gian dịch theo từng window, sai lệch subtitle/voice so với clock, số lần rebuffer, khả năng seek và độ chính xác tại discontinuity. Dựa trên mẫu Motphim và thử nghiệm HLS tổng hợp, kiến trúc đã có cơ sở kỹ thuật tốt để triển khai bước tiếp theo. Cần hoàn thiện adapter và kiểm thử end-to-end trực tiếp trước khi xác nhận hỗ trợ một website hoặc tất cả server của website đó.
