# EM Chess PC — Stealth Pro Rules (Mandatory Project Skill)

Mọi thay đổi mã nguồn, giao diện, quy trình build và kiểm thử trong dự án `emchess-pc` **BẮT BUỘC** tuân thủ nghiêm ngặt 4 nguyên tắc sau:

## 1. 100% WebSocket Native
- Mọi thao tác **đọc trạng thái bàn cờ**, **tự động đi quân (Auto-Move)** và **tự động chat (Auto-Chat)** phải đi trực tiếp qua hook `window.WebSocket` (`originalSend.call(activeSocket, payload)`).
- **TUYỆT ĐỐI KHÔNG** dùng click chuột giả lập (`webContents.sendInputEvent`, `dispatchEvent` MouseEvent trên canvas), KHÔNG can thiệp DOM ô nhập chat, KHÔNG chụp màn hình hay OCR, KHÔNG sử dụng VPN.

## 2. Zero Tech Leak
- **Cấm tuyệt đối** hiển thị các từ khóa kỹ thuật, tên engine, cổng nội bộ hay URL socket trên giao diện (`src/renderer/`) và bản build release:
  - Danh sách từ cấm trên UI: `Pikafish`, `NNUE`, `Book 33,000`, `extreme_book`, `Socket.IO`, `ChessDB`, `EcoPonder`, `127.0.0.1`, `wss://`, `sv.ziga.games`, `Engine`, `WebView Socket.IO`.
- Tiêu đề cửa sổ chỉ để `EM Chess PC`, ẩn thanh menu Windows (`Menu.setApplicationMenu(null)` + `autoHideMenuBar: true`), xóa thanh địa chỉ, xóa các nút chọn file binary/book và xóa khung nhật ký kỹ thuật.
- Tài nguyên đóng gói dùng tên trung tính hệ thống: `core_svc.bin`, `weights.dat`, `cache.dat`.
- Chặn DevTools (`F12`, `Ctrl+Shift+I`, `Ctrl+Shift+J`, `Ctrl+U`, chuột phải Inspect) và tắt `console.log` trên bản production.

## 3. Human-like Anti-AI
- **Cấm bắn gói tin 0ms** dưới mọi hình thức (kể cả khi trúng Book, Cloud hay Ponder Hit).
- Mọi gói tin Auto-Move phải chờ theo phân phối tự nhiên (Gaussian / Log-normal) theo giai đoạn và độ phức tạp thế cờ:
  - Khai cuộc: `0.9s – 2.3s`
  - Trung cuộc bình thường: `1.8s – 5.5s`
  - Thế cờ phức tạp / đổi quân lớn: `4.0s – 9.0s`
- Mọi gói tin Auto-Chat phải chờ tự nhiên `1.5s – 4.0s` sau sự kiện (giả lập thời gian gõ phím) và có cooldown chống spam.
- Chế độ mặc định là **`Tự nhiên (Chống quét AI)`**: sử dụng MultiPV (top 2–3 nước) để thỉnh thoảng chọn nước mạnh thứ 2 (chênh nhỏ `≤ 25–45cp`) ở trung cuộc nhằm tránh khớp 100% nước máy, nhưng luôn giữ nước bắt buộc khi bị chiếu, ăn quân miễn phí hoặc sát cục.
- Tự động nhận diện chế độ **Khán giả (Spectator)** và khóa ngay Auto-Move + Auto-Chat.

## 4. Cross-Check Before Push
Trước khi commit và push lên `main`, bắt buộc tự kiểm tra chéo:
1. Xác nhận 100% Auto-Move và Auto-Chat đi qua `ws.send()`, không tồn tại `sendInputEvent` hay click canvas giả lập.
2. Quét toàn bộ `src/renderer/` đảm bảo **0 chuỗi lộ kỹ thuật** trong danh sách cấm.
3. Chạy `npm run typecheck`, `npm run build` và `npm test` pass 100%.
4. Kiểm chứng workflow GitHub Actions build ra duy nhất 1 file `EM-Chess-PC.exe` và đăng thành công lên GitHub Releases.
