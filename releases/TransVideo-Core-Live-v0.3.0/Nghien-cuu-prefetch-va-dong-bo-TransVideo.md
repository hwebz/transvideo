# Nghiên cứu prefetch và đồng bộ video, phụ đề, giọng đọc

Khảo sát TransVideo AI 1.1.4 đang được cài trong Brave và đối chiếu với TransVideo Core Live. Tham chiếu kiến trúc đầy đủ tại [báo cáo ban đầu](Kien-truc-TransVideo-AI-1.1.4.md).

## 1. Nguyên nhân lệch thời gian ở bản demo hiện tại

Bản extension hiện chạy LiveSession. AudioWorklet thu PCM từ tabCapture, VAD gom âm thanh thành đoạn, 9router chạy STT, LLM và TTS. Content script hiển thị câu gần nhất khi kết quả dịch tới. LiveDubbingQueue phát những clip đã tổng hợp theo thứ tự đến, nên thời gian phát phụ thuộc độ trễ API và hàng đợi. PCM được tính thời gian từ lúc bắt đầu capture, trong khi đồng bộ VOD cần dùng timestamp trên chính video.

Kết quả thử trực tiếp YouTube ở lần trước cho thấy thời gian trung bình từ lúc VAD nhả chunk đến subtitle là 3,33 giây ở chế độ chỉ phụ đề và 5,96 giây ở chế độ lồng tiếng. Với lồng tiếng, audio được tổng hợp xong sau trung bình 7,00 giây, p95 là 9,07 giây. Thời gian gom chunk và hàng đợi phát voice còn làm tăng độ trễ người xem cảm nhận. [Kết quả benchmark extension](output/extension-demo/evaluation.md).

tabCapture trả một media stream của tab đang được trình duyệt phát. Để xử lý câu tương lai, hệ thống cần caption track đã có hoặc một nguồn media VOD có thể đọc độc lập với vị trí đang xem. [Chrome tabCapture](https://developer.chrome.com/docs/extensions/reference/api/tabCapture/).

## 2. TransVideo AI 1.1.4 làm gì để đồng bộ?

| Lớp | Cơ chế đã xác nhận trong mã cài đặt | Ý nghĩa |
|---|---|---|
| Dò nguồn | Page hook chạy từ document_start, lấy metadata player, timedtext, TextTrack và ứng viên media URL | Có thể biết trước nội dung chưa phát |
| Caption track | YouTube/Bilibili/HTML5 caption đầy đủ có thời gian bắt đầu/kết thúc | Bỏ qua STT khi đã có lời thoại |
| Audio prefetch | Chuẩn bị nguồn MP4/M4A/HLS, lấy audio, HTTP Range hoặc audio segments, giải mã PCM | Có thể lấy âm thanh tương lai khi video đang tạm dừng |
| ASR và dịch | Cắt vùng audio theo khoảng lặng, xử lý ASR, giữ timestamp, dịch theo nhóm và ngữ cảnh | Giảm số request nhỏ, tăng khả năng giữ trọn câu |
| Chunk scheduler | Ưu tiên đoạn đang xem, rồi các đoạn trong lookahead; theo dõi vùng liên tục sẵn sàng | Luôn chuẩn bị nội dung trước con trỏ phát |
| Ordered TTS queue | Tổng hợp nhiều block song song, commit theo thứ tự thời gian | Tránh phát sai thứ tự khi API trả kết quả khác thứ tự |
| Playback gate | Tạm dừng video lúc thiếu nội dung vùng cần phát và tự resume khi đủ buffer | Chuyển độ trễ xử lý thành thời gian buffering |
| Timeline dubbing | Lập lịch theo video.currentTime, cân nhắc clip dài, tốc độ phát, câu kế tiếp, bỏ trùng | Phát voice gần đúng đoạn lời thoại đang xem |
| Hiển thị subtitle | Khi chỉ dùng subtitle, chọn cue theo timestamp. Khi dubbing, ưu tiên cue của đoạn voice đang phát | Subtitle, audio đã dịch và video cùng một timeline |
| Cache | Lưu bản dịch text, phạm vi đã xử lý và thông tin nguồn video, dùng lại khi xem tiếp hoặc đổi voice | Giảm xử lý lặp lại |

### Các giá trị quan sát trong phiên bản 1.1.4

| Tham số | Giá trị trong mã |
|---|---|
| Chunk mặc định | 26 giây |
| Lookahead VOD thường | 60 giây |
| Cửa sổ AI contextual | Toàn bộ nếu ≤ 180 giây. Mở đầu 50 giây và các cửa sổ 100 giây với video dài hơn |
| Lookahead AI contextual | 75 giây |
| Overlap cửa sổ AI | Mặc định 1,5 giây |
| Ordered TTS thực tế do controller tạo | 4 tác vụ song song, 1 block đầu để mở gate, giới hạn lookahead 60 giây, soft rescue 8 giây, hard timeout 120 giây |
| Block TTS theo planner | Các hằng số mục tiêu 10–20 giây, tối đa 399 ký tự, block thực tế còn phụ thuộc câu và khoảng lặng |
| Gate VOD thông thường | Chờ buffer an toàn tối đa khoảng 16 giây trước khi mở phát. Video rất ngắn (≤ 25 giây) có nhánh chờ xử lý toàn bộ. Điều kiện Ordered TTS có thể mở phát sớm hơn |

Các con số trên là tham số và điều kiện đọc được trong mã. Chế độ thực tế phụ thuộc nguồn video, lựa chọn dịch/voice, cache, tốc độ dịch vụ và trạng thái phát. Nghiên cứu này xác nhận logic client của TransVideo 1.1.4 qua mã cài đặt, còn tốc độ dịch vụ Selltool cần benchmark riêng.

~~~mermaid
flowchart LR
    C[Caption track có timestamp] --> T[Dịch]
    M[Nguồn media VOD] --> A[Đọc audio tương lai]
    A --> S[ASR + timestamp]
    S --> T
    T --> Q[TTS song song]
    T --> R[Kho cues]
    Q --> R
    R --> G[Kiểm tra vùng sẵn sàng]
    G -->|Đủ buffer| P[Phát video]
    P -->|currentTime| X[Subtitle + voice theo timeline]
    P -->|Tiến trình phát| A
    G -->|Thiếu buffer| H[Tạm dừng và nạp thêm]
    H --> G
~~~

currentTime là thời điểm phát trong media, và requestVideoFrameCallback có thể cung cấp timestamp của frame đang trình chiếu. Các API này phù hợp để trigger subtitle/voice đã chuẩn bị. [HTMLMediaElement.currentTime](https://developer.mozilla.org/en-US/docs/Web/API/HTMLMediaElement/currentTime), [requestVideoFrameCallback](https://developer.mozilla.org/en-US/docs/Web/API/HTMLVideoElement/requestVideoFrameCallback).

## 3. Phần core hiện có và những việc cần hoàn thiện

| Thành phần | Trạng thái hiện tại |
|---|---|
| VodSession | Có cửa sổ VOD, advanceTo(), seek(), cache, chạy ASR/dịch và TTS chồng lấp |
| planVodWindows() | Có cửa sổ 26 giây, overlap 1,5 giây, chế độ contextual 50/100 giây |
| PlaybackSynchronizer | Có buffer gate theo readyRanges, chọn clip theo thời gian video, offset phát khi seek, ducking và hủy clip |
| scheduleDub() | Có lịch voice, giới hạn tốc độ phát và tránh clip phát chồng |
| FfmpegMediaAdapter | Có thể đọc interval VOD từ file hoặc URL trong Node/desktop/backend |
| Browser extension | Cần nối nguồn caption toàn track hoặc audio VOD với VodSession và nối player clock với PlaybackSynchronizer |
| Buffer gate | Cần cấu hình theo độ trễ thực tế, phân biệt coverage ASR, subtitle và voice, và xác minh đủ câu/clip trước khi đánh dấu sẵn sàng |
| Biên cửa sổ và timestamps | Cần xử lý các câu bắt đầu trong overlap nhưng kéo dài vào cửa sổ mới, đặc biệt với STT text-only |

Các tệp chính của core gồm [engine.ts](src/core/engine.ts), [timeline.ts](src/core/timeline.ts), [sources.ts](src/core/sources.ts), [media.ts](src/node/media.ts) và [offscreen.ts](extension/src/offscreen.ts).

## 4. Kiểm tra VOD bằng chính 9router

Chạy thử core VodSession.advanceTo(0) với đoạn 35,016 giây của [video YouTube đã cung cấp](https://www.youtube.com/watch?v=xVgPD4R5teI), không dùng cache, tiếng Anh → tiếng Việt, style Dẫn chương trình, giọng Sarah. Nguồn là tệp video đã tải từ lần benchmark extension trước. Core đọc trước audio bằng FFmpeg local và vẫn dùng STT/LLM/TTS thực của 9router.

| Mốc | Thời gian từ lúc mở session |
|---|---:|
| ASR vùng 0–26 giây bắt đầu | 0,05 s |
| ASR vùng đầu hoàn tất, bắt đầu dịch | 3,48 s |
| 4 cue dịch đầu tiên sẵn sàng | 14,54 s |
| 4 clip voice vùng đầu commit | 21,58 s |
| Toàn bộ 35,016 giây được xử lý thành trạng thái ready | 22,56 s |

5 cue đã dịch và 5 clip giọng Sarah được tạo. Tốc độ xử lý tổng thể trên mẫu này tương đương 1,55 giây nội dung mỗi giây chờ. Đây là kết quả một đoạn ngắn để kiểm tra tính khả thi, chưa đại diện cho tốc độ ổn định trên video dài. Request dịch đầu mất 11,06 giây, vì vậy cửa sổ mở đầu 26 giây làm tăng thời gian khởi động. First-window TTS đã hoàn tất khoảng giây 19,31 nhưng commit vào giây 21,58 khi cửa sổ kế tiếp đã dịch xong.

**Phát hiện cần sửa trước khi tích hợp browser VOD.** Trong lần chạy này có khoảng 27,5–32 giây thiếu cue dù transcript live trước đó ghi nhận có lời thoại. Cửa sổ thứ hai đọc từ giây 24,5, và STT text-only xử lý đoạn có mốc bắt đầu trước biên logic 26 giây. Bộ lọc prepareWindow() hiện loại cue có start nằm trước biên logic, nên có nguy cơ mất phần lời nói kéo dài qua biên. Core vẫn báo readyRanges phủ toàn video. Cần giữ hoặc chia phần giao biên, chống trùng theo timestamp/text, phát hiện transcript bị thiếu, và xác định coverage bằng kết quả đã xử lý hợp lệ.

[Dữ liệu đo VOD thực tế](output/vod-prefetch-research/core-vod-evaluation.json).

## 5. Thiết kế đề xuất cho bản tiếp theo

### Nguồn dữ liệu

1. Ưu tiên caption track đầy đủ có timestamp, tìm từ player metadata hoặc HTML5 TextTrack.
2. Nếu thiếu caption, dùng nguồn audio VOD có thể đọc theo khoảng thời gian bằng browser adapter, hoặc FFmpeg qua local media service trên desktop. Các nguồn media phải là nội dung hiện tại mà ứng dụng có quyền truy cập.
3. Với livestream hoặc media chỉ capture được khi đang phát, tiếp tục dùng LiveSession. Đồng bộ hoàn toàn cho trường hợp này đòi hỏi nguồn phát trễ có khả năng time-shift hoặc một presentation buffer cho cả hình lẫn âm thanh.

### Rolling buffer và playback gate

| Tham số đề xuất ban đầu | Giá trị |
|---|---|
| Cửa sổ mở đầu | 8–12 giây audio, điều chỉnh theo khoảng lặng và câu thoại |
| Startup buffer | 2–3 cue liên tiếp và khoảng 10–15 giây nội dung đã sẵn sàng, tính cả khoảng lặng đã xác nhận |
| Lookahead | 30–60 giây, có thể tăng khi API chậm hoặc video phát nhanh |
| Low watermark | Khoảng 3–5 giây trước khi cần nạp lại, điều chỉnh theo tốc độ xử lý |
| Trạng thái sẵn sàng | Caption đã dịch, cùng với audio đã decode nếu bật dubbing |
| Pipeline | STT vùng kế tiếp, LLM batch, TTS của vùng trước chạy chồng lấp, giới hạn concurrency theo năng lực 9router |
| Seek | Hủy request lỗi thời, dừng voice, chọn vùng gần điểm seek nhất, phục hồi khi buffer đủ |

Các ngưỡng cần được điều chỉnh bằng p95 thời gian xử lý và tốc độ phát thực tế. Ví dụ voice pipeline có p95 khoảng 9 giây ở lần chạy live trước, vì vậy buffer chỉ 2–3 câu rất ngắn có thể bị cạn. Cần đảm bảo coverage liên tục theo giây, kết hợp số cue để mở phát nhanh. Cho phép bắt đầu ở phạm vi nhỏ ngay khi đủ nội dung, đồng thời chuẩn bị phạm vi tiếp theo.

### Đồng bộ khi phát

- Chọn cue bằng video.currentTime. Phụ đề có timestamp gốc, có thể chia câu dài hoặc dùng timestamp chi tiết hơn ở nguồn hỗ trợ.
- Tính slot bắt đầu và kết thúc của voice theo cue. Dùng thời lượng audio thực để điều chỉnh tốc độ đọc ở giới hạn nghe tự nhiên. Nếu câu dịch dài, dùng phiên bản lời đọc ngắn gọn của LLM và/hoặc giảm tốc video trong trường hợp cần giữ đồng bộ nghiêm ngặt.
- Khi voice bắt đầu, thêm sự kiện playback gồm cue ID và vị trí video. Khi voice kết thúc, cập nhật subtitle theo cue hoặc độ tiến triển thực tế. Dùng video clock làm chuẩn và theo dõi sai lệch.
- Nếu người dùng pause, seek hoặc đổi tốc độ, dừng/điều chỉnh clip bằng offset tương ứng. Khi vùng gần con trỏ chưa đủ, chuyển sang buffering và nhớ ý định phát của người dùng.

### Chỉ số nghiệm thu

| Chỉ số | Cách đánh giá |
|---|---|
| Startup time | Thời gian từ thao tác bắt đầu tới lúc video được phát với 2–3 câu sẵn sàng |
| Ready ahead | Số giây có dữ liệu subtitle/voice hợp lệ liên tục trước con trỏ hiện tại |
| Processing throughput | Số giây media được chuẩn bị mỗi giây thực, cần duy trì lớn hơn playback rate để buffer tăng |
| Subtitle timing error | Sai lệch giữa lúc cue hiện và timestamp trên video, kỳ vọng trong khoảng 100–200 ms khi timestamp nguồn chính xác |
| Voice timing error | Sai lệch giữa lúc bắt đầu voice và lịch trên video, mục tiêu ban đầu trong khoảng 200–300 ms khi audio đã sẵn sàng |
| Voice overlap/rỗng | Số voice phát chồng, cue thiếu audio và khoảng lời thoại bị mất |
| Rebuffering | Số lần và tổng thời gian tạm dừng sau startup |
| Seek recovery | Thời gian nạp lại buffer ở vị trí mới và xác nhận không phát nhầm voice cũ |

Các mục tiêu sai lệch trên áp dụng cho việc lập lịch phát, với giả thiết timestamp nguồn đủ chính xác. Độ chính xác theo từng từ hoặc lip-sync cần alignment chi tiết hơn với tín hiệu audio.

## 6. Mã nguồn TransVideo đối chiếu

Các tệp thuộc bản cài đặt 1.1.4, dùng làm nguồn khảo sát kỹ thuật.

- [caption-track.js](<C:/Users/hadmh/AppData/Local/BraveSoftware/Brave-Browser/User Data/Default/Extensions/aofdelmbkdeegjindlaacklmgjlenedm/1.1.4_0/src/adapters/groups/caption-track.js:195>) — đọc track YouTube trước và chuyển nhánh khi thiếu CC.
- [service-worker.js](<C:/Users/hadmh/AppData/Local/BraveSoftware/Brave-Browser/User Data/Default/Extensions/aofdelmbkdeegjindlaacklmgjlenedm/1.1.4_0/src/background/service-worker.js:1659>) — chuẩn bị audio VOD.
- [chunk-scheduler.js](<C:/Users/hadmh/AppData/Local/BraveSoftware/Brave-Browser/User Data/Default/Extensions/aofdelmbkdeegjindlaacklmgjlenedm/1.1.4_0/src/core/chunk-scheduler.js:156>) — ưu tiên cửa sổ gần con trỏ phát.
- [controller.js](<C:/Users/hadmh/AppData/Local/BraveSoftware/Brave-Browser/User Data/Default/Extensions/aofdelmbkdeegjindlaacklmgjlenedm/1.1.4_0/src/content/controller.js:511>) — quyết định hold/release video.
- [Cấu hình Ordered TTS](<C:/Users/hadmh/AppData/Local/BraveSoftware/Brave-Browser/User Data/Default/Extensions/aofdelmbkdeegjindlaacklmgjlenedm/1.1.4_0/src/content/controller.js:5225>) — cấu hình queue thực tế.
- [tts-block-planner.js](<C:/Users/hadmh/AppData/Local/BraveSoftware/Brave-Browser/User Data/Default/Extensions/aofdelmbkdeegjindlaacklmgjlenedm/1.1.4_0/src/core/tts-block-planner.js:431>) — kiểm tra điều kiện sẵn sàng trước khi phát.
- [dubbing-player.js](<C:/Users/hadmh/AppData/Local/BraveSoftware/Brave-Browser/User Data/Default/Extensions/aofdelmbkdeegjindlaacklmgjlenedm/1.1.4_0/src/content/dubbing-player.js:916>) — phát voice theo timeline.
- [Hiển thị subtitle](<C:/Users/hadmh/AppData/Local/BraveSoftware/Brave-Browser/User Data/Default/Extensions/aofdelmbkdeegjindlaacklmgjlenedm/1.1.4_0/src/content/controller.js:4051>) — hiển thị subtitle theo video và voice đang phát.
