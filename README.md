# EM Chess PC (v3.9)

Phiên bản PC (Electron + TypeScript) mang **trọn bộ 1:1 logic lối đánh của `EM-Chess.apk` v3.9** lên máy tính, sử dụng kết nối **WebView Socket.IO / WebSocket trực tiếp** (hoàn toàn **không dùng VPN**, không cần quyền quản trị mạng, không gắn module license).

## 1. Toàn bộ logic lối đánh đã port 1:1 từ APK v3.9

| Module APK gốc (`com.xiangqi.assistant`) | Module PC (`src/`) | Tính năng chính |
|---|---|---|
| `XiangqiRules` + `BoardStateTracker` | `src/core/xiangqiRules.ts` | Luật Cờ Tướng đầy đủ, sinh nước hợp lệ, kiểm tra chiếu/lộ mặt tướng, `TacticalBoardMetrics` (tổng quân, Xe/Pháo/Mã, quân qua sông) |
| `OpeningBookManager` + `assets/extreme_book.bin` | `src/core/openingBook.ts` | Đọc trực tiếp file `assets/extreme_book.bin` (33.000 thế) với **SplitMix64 Zobrist hash khớp từng bit** (`XQEXTREM` seed), ưu tiên khai cuộc Đỏ công sát (`45% h2e2`, `45% b2e2`, `10% c3c4`), chọn ngẫu nhiên có trọng số ≥ 70% maxWeight |
| `CloudBookPrefetcher` | `src/core/cloudBook.ts` | Truy vấn `https://www.chessdb.cn/chessdb.php?action=queryall`, bộ nhớ đệm LRU 2000 (positive + negative), tự động prefetch song song 4 nhánh đáp trả của đối thủ |
| `SharpMoveSelector` | `src/core/sharpMoveSelector.ts` | Chống đổi Xe/quân lớn hòa (`isRookCapture`, `isMajorEqualTrade`), cộng điểm công sát (`computeAggressionBonus`: qua sông +12, tiến sâu +6, trung lộ d/e/f +6, chiếu +15), `selectAttackCloudMove`, `selectSharpCloudMove`, `LiveCloudTracker` |
| `MaxStrengthStrategy` + `ZnccGameLoop` | `src/core/maxStrengthStrategy.ts` | Tính thời gian thích ứng (`Auto`), `KillerBoost`, `InstantMateCut`, phá cờ lặp MultiPV=3 (`shouldBreakRepetition`, `shouldTriggerThirdRepetitionBreak`, `pickBestNonRepeatingMove`), ngưỡng chấp nhận Ponder Hit |
| `SmartEarlyStopTracker` | `src/core/smartEarlyStop.ts` | Dừng sớm thông minh giữ nguyên ngưỡng APK: `MATE`, `CAP_NODES`, `DRAW`, `WIN`, `PV4`, `NORM` |
| `XiangqiEngine` | `src/core/pikafishEngine.ts` | Chạy Pikafish native UCI, tự cấu hình bộ chống hòa (`DrawValue=-25`, `Contempt=30`, `Skill Level=20`, `RepetitionRule=true`, `DrawRule=true`), kiểm tra NNUE, Watchdog Salvage, **Multi-Branch EcoPonder** (2 nhánh 70/30, LRU 200) |
| `ZigaSocketBridge` + `ZigaMemoryStore` | `src/core/moveDecisionEngine.ts` & `src/core/matchStore.ts` | Chuỗi quyết định đầy đủ: `ONLY` → `BOOK` → `CLOUD` → `P-HIT` → `CLOUD_LIVE` → `Pikafish Search` → `ANTI_REP (MultiPV=3)` → `Post-move Prefetch & EcoPonder` |
| `ZigaProtocolDecoder` | `src/protocol/zigaProtocol.ts` & `src/protocol/socketIoBridge.ts` | Giải mã cả **Socket.IO / Engine.IO (`42["event", {...}]`)** lẫn gói nhị phân Ziga (`CMD_MOVE=28`, `0x2C`, `0xC6`, `0x8A`/`0xFD`...) qua **WebView Preload Hook** (`src/main/webviewPreload.ts`) thay cho VPN |

## 2. Kết nối WebView Socket.IO (Không dùng VPN)

* Cửa sổ bên trái là **Chromium WebView tích hợp sẵn** (`src/main/webviewPreload.ts`).
* Khi bạn mở bàn cờ web trong WebView, preload hook tự động bắt mọi frame **Socket.IO / WebSocket (`IN` & `OUT`)** trực tiếp trong trang — **không tạo giao diện VPN ảo**.
* Đồng thời ứng dụng mở sẵn **Socket.IO Hub cục bộ tại `127.0.0.1:18091`** và cho phép kết nối trực tiếp tới URL Socket.IO bên ngoài từ thanh công cụ.

## 3. Cài đặt & Chạy trên PC (Windows / Linux / macOS)

### Cách 1: Click 1 cái là chạy ngay (Khuyên dùng trên Windows — không cần cài Node.js)
1. Tải duy nhất file **`EM-Chess-PC.exe`** tại trang [GitHub Releases](https://github.com/xiandao839-star/emchess-pc/releases/tag/latest) (link trực tiếp: `https://github.com/xiandao839-star/emchess-pc/releases/download/latest/EM-Chess-PC.exe`).
2. Click đúp vào **`EM-Chess-PC.exe`** để chạy ngay — đã nhúng sẵn `pikafish.exe`, `pikafish.nnue` và `extreme_book.bin`.

### Cách 2: Chạy từ mã nguồn trên Windows (1 click)
Clone/tải repo rồi click đúp **`Run-EMChess.bat`** — script sẽ tự kiểm tra `npm install`, tải `pikafish.exe` + `pikafish.nnue` nếu chưa có, build và mở ứng dụng.

### Cách 3: Chạy thủ công qua dòng lệnh (Windows / Linux / macOS)
```bash
# 1. Cài đặt dependencies
npm install

# 2. Tải Pikafish binary & pikafish.nnue chính thức vào thư mục ./engine/
npm run setup:engine

# 3. Chạy ứng dụng PC
npm run dev

# Hoặc tự đóng gói thành 1 file EM-Chess-PC.exe duy nhất trên Windows:
npm run pack:win
```

## 4. Kiểm thử độ khớp logic với APK

```bash
npm run typecheck
npm test
```
