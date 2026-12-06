# NexaForge (Tiếng Việt)

> **"Kubernetes cho các AI Coding Agent — Một dự án. Nhiều AI agent phối hợp. Kết quả được kiểm chứng bằng bằng chứng thực."**

**Giấy phép:** `Apache-2.0` · **Phiên bản:** `0.1.0` · **Môi trường chạy:** `Node.js >= 24.0.0` (tích hợp sẵn `node:sqlite` WAL + FTS5) · **Trình quản lý gói:** `pnpm@9.15.9` · **Mức cô lập mặc định:** `T1_RESTRICTED_ENV` (Tách biệt nhánh làm việc Git worktree + giới hạn biến môi trường tiến trình)

🌐 **Ngôn ngữ:** [English (README.md)](./README.md) | **Tiếng Việt**

📖 **Tài liệu hướng dẫn:** [Cài đặt](./docs/guides/INSTALLATION.md) · [Bắt đầu nhanh](./docs/guides/QUICKSTART.md) · [Hướng dẫn cho nhà phát triển](./docs/guides/DEVELOPER_GUIDE.md) · [Viết Adapter mới](./docs/guides/ADAPTER_DEVELOPMENT.md) · [Viết Workflow & Skill](./docs/guides/WORKFLOW_AND_SKILL_DEVELOPMENT.md) · [Kiến trúc hệ thống](./docs/ARCHITECTURE.md) · [Chính sách bảo mật](./SECURITY.md) · [Lộ trình phát triển](./ROADMAP.md)

---

## 1. NexaForge là gì?

**NexaForge** là nền tảng điều phối đa tác tử lập trình AI (multi-agent coding orchestration) mã nguồn mở (`Apache-2.0`), ưu tiên chạy cục bộ (`local-first`) ngay trên máy của lập trình viên. Thay vì giao toàn quyền cho một vòng lặp nhắc lệnh AI tự sửa mã nguồn rồi tự tuyên bố "đã xong", NexaForge tách bạch hoàn toàn **Mặt phẳng Điều khiển Tất định (Deterministic Control Plane)** (lập lịch DAG, cô lập Git worktree, khóa quyền ghi tệp, định tuyến, lọc bí mật, giới hạn ngân sách và 8 cổng kiểm chứng) khỏi **Mặt phẳng Thực thi AI Không tin cậy (Untrusted AI Execution Plane)**.

NexaForge cho phép bạn phối hợp nhiều công cụ AI CLI khác nhau trên cùng một dự án—như **OpenAI Codex CLI**, **Google Antigravity CLI (`agy`)**, **Anthropic Claude Code**, **Google Gemini CLI**, **OpenCode**, **Cursor Agent CLI** và **Ollama**—theo đồ thị công việc phi chu trình (DAG), tự động chạy bộ kiểm thử thật của kho mã, bắt buộc một agent độc lập khác đánh giá chéo (`reviewer != author`) và ghi nhận toàn bộ lịch sử vào chuỗi băm bất biến SHA-256 trên SQLite WAL.

---

## 2. Vì sao cần NexaForge?

Khi làm việc với nhiều công cụ AI Coding trên một dự án thực tế, các nhóm phát triển thường gặp 5 vấn đề cốt lõi:

1. **Ảo giác tự báo cáo thành công ("100% Tests Passed!"):** Agent có thể thoát với mã `0` và khẳng định mọi bài kiểm thử đã vượt qua trong khi thực tế chưa hề chạy test, đã chèn `.skip` để bỏ qua bài kiểm tra lỗi, hoặc làm hỏng module khác.
2. **Xung đột cây thư mục khi chạy song song:** Cho 2–3 agent cùng sửa một thư mục làm việc dẫn tới hỏng `.git/index`, ghi đè tệp lẫn nhau và trộn lẫn các thay đổi chưa được kiểm chứng.
3. **Định tuyến cảm tính & đứt gãy khi hết hạn ngạch (Quota):** Khi một nhà cung cấp chạm trần giới hạn (`E_QUOTA_EXHAUSTED`), việc chuyển ngữ cảnh thủ công sang công cụ khác vừa mất thời gian vừa dễ làm lộ khóa bí mật `.env`.
4. **Nguy cơ Prompt Injection vào bộ điều phối:** Nếu để LLM trực tiếp quyết định trạng thái công việc hoặc kết luận hoàn thành, văn bản độc hại trong kho mã nguồn có thể đánh lừa hệ thống duyệt các thay đổi sai phạm.
5. **Lỗi biên dịch C++ addon trên Windows:** Nhiều công cụ phụ thuộc `better-sqlite3` / `node-gyp` gây lỗi cài đặt trên máy Windows thiếu Visual Studio C++ Build Tools.

NexaForge giải quyết tận gốc các vấn đề trên: **LLM không bao giờ có quyền chuyển trạng thái công việc**, mọi tác vụ chạy trong Git worktree riêng biệt kèm kiểm tra xung đột `git merge-tree` trước khi gộp nhánh, lưu trữ trên `node:sqlite` tích hợp sẵn của Node.js `v24+` (không cần biên dịch C++, hỗ trợ sẵn tìm kiếm toàn văn FTS5), và **không một tác vụ nào đạt trạng thái `COMPLETED` nếu thiếu bằng chứng kiểm chứng độc lập**.

---

## 3. Các điểm khác biệt cốt lõi

- **🛡️ Nguyên tắc "Không bằng chứng — Không hoàn thành" (`@nexaforge/verifier`):** Đường ống kiểm chứng tất định gồm **8 cổng (`G1`–`G8`)**: `G1_EXECUTION_PROOF` (bằng chứng tiến trình & mã băm), `G2_FILE_SCOPE` (kiểm soát phạm vi tệp được phép sửa, chặn symlink/NTFS junction thoát ly), `G3_TEST_EXECUTION` (NexaForge trực tiếp chạy lệnh test thật với `shell: false`), `G4_REGRESSION` (chống xóa assert hoặc thêm `.skip`), `G5_SECURITY_SCAN` (quét rò rỉ khóa bí mật và mẫu nguy hiểm trong bản diff), `G6_INDEPENDENT_REVIEW` (đánh giá chéo bởi agent khác tác giả), `G7_ACCEPTANCE_CRITERIA` (kiểm tra từng tiêu chí nghiệm thu `AC-*`) và `G8_FINAL_DECISION` (`ACCEPT` / `REWORK` / `REJECT`), gắn với 5 cấp độ xác thực thứ bậc (`AGENT_REPORTED_SUCCESS` -> `HUMAN_APPROVED`).
- **⏱️ Máy trạng thái 13 bước & Bộ lập lịch DAG tất định (`@nexaforge/scheduler`):** Quản lý 13 trạng thái chuẩn (`CREATED`, `PLANNED`, `QUEUED`, `ASSIGNED`, `RUNNING`, `BLOCKED`, `RETRYING`, `REVIEWING`, `VERIFYING`, `AWAITING_APPROVAL`, `COMPLETED`, `FAILED`, `CANCELLED`) qua giao dịch SQLite `BEGIN IMMEDIATE`, kiểm tra chu trình Kahn, xếp hàng theo đường găng (critical path), cấp phát khóa thuê bao có `fencing_token` đơn điệu và khôi phục an toàn sau sự cố sập nguồn (`resume`).
- **🧭 Bộ định tuyến đa tác tử minh bạch (`@nexaforge/router`):** Chấm điểm theo chính sách `QUALITY_FIRST`, `COST_FIRST`, `BALANCED` hoặc `CUSTOM` dựa trên cận dưới khoảng tin cậy Wilson 95% qua 13 hạng mục benchmark, gắn nhãn nguồn gốc dữ liệu trung thực (`MEASURED`, `INSUFFICIENT_DATA`, `UNRATED`, `DEMO`), hỗ trợ quy tắc cứng (`LOCAL_ONLY`, `ALLOW_PROVIDERS`, `MAX_ESTIMATED_COST_USD`) và tự động tạm nghỉ/chuyển giao hợp lệ khi hết quota mà không lách điều khoản dịch vụ.
- **🌿 Cô lập Git Worktree & Gộp nhánh nguyên tử (`@nexaforge/workspace`):** Mỗi lần thử thực thi chạy tại `.nexaforge/worktrees/<wt_id>` trên nhánh riêng `nexaforge/<wfr_id>/<taskKey>/att-<n>`, khóa quyền đọc/ghi theo glob và kiểm tra xung đột bằng `git merge-tree --write-tree` mà không làm bẩn nhánh gốc của người dùng.
- **🧠 Bộ nhớ SQLite FTS5 & Gói bàn giao sạch bí mật (`@nexaforge/memory` & `@nexaforge/security`):** Tìm kiếm toàn văn BM25 (`unicode61`), quản lý phiên bản tri thức dự án và đóng gói bàn giao `HandoffPackage` đã đi qua bộ lọc 17 quy tắc ẩn khóa bí mật (`secretScanPassed: true`).

---

## 4. Tính năng đã kiểm chứng hoạt động thực tế (`v0.1.0`)

Toàn bộ các thành phần dưới đây đã được cài đặt hoàn chỉnh trong kho mã nguồn và vượt qua kiểm thử đơn vị, tích hợp, kiểm thử tương thích SDK và kiểm thử trình duyệt thật Playwright Chrome E2E:

| Phân hệ | Gói Workspace | Khả năng đã được kiểm chứng |
|---|---|---|
| **Hợp đồng dữ liệu (`L0`)** | `@nexaforge/contracts` | Schema Zod nghiêm ngặt, định danh ULID, bảng chuyển tiếp 13 trạng thái, kiểu dữ liệu 8 cổng, mã thoát CLI `0/1/2/3/4/5/130`. |
| **Bảo mật & Giám sát tiến trình (`L1`/`L2`)** | `@nexaforge/security`, `@nexaforge/sandbox` | `resolveInside()` (`fs.realpathSync.native`, chặn NTFS junction/UNC/ADS/tên thiết bị Windows), khởi chạy `shell: false` cho `.exe`/`.cmd` (tuyệt đối không chạy `.ps1`), danh sách trắng biến môi trường, diệt cây tiến trình có đối chiếu thời điểm khởi tạo (`taskkill /PID /T /F`), bộ lọc 17 mẫu bí mật. |
| **Cơ sở dữ liệu & Chuỗi sự kiện (`L1`)** | `@nexaforge/database`, `@nexaforge/event-bus`, `@nexaforge/telemetry` | Node 24 `node:sqlite` chế độ WAL, bảng `STRICT`, trigger chặn sửa/xóa bảng `events`, chuỗi băm SHA-256 `prev_hash -> hash`, nhật ký có cấu trúc (mặc định TẮT hoàn toàn telemetry gửi ra ngoài). |
| **Không gian làm việc, Bộ nhớ & Ngân sách (`L2`)** | `@nexaforge/workspace`, `@nexaforge/memory`, `@nexaforge/budget`, `@nexaforge/benchmark`, `@nexaforge/registry` | Quản lý vòng đời Git worktree, khóa sở hữu tệp, kiểm tra xung đột `git merge-tree`, bộ nhớ FTS5 + gói bàn giao, sổ cái ngân sách gắn nhãn nguồn gốc (`AUTO_PAUSE_CHECKPOINT`), 13 danh mục benchmark. |
| **Động cơ Quyết định & Cổng kiểm chứng (`L3`)** | `@nexaforge/scheduler`, `@nexaforge/router`, `@nexaforge/verifier` | Kiểm tra DAG phi chu trình, cấp phát lease, giải thích quyết định định tuyến (`--route-explain`), kiểm chứng 8 cổng `ForgeVerifier`. |
| **SDK Adapter & 8 Bộ kết nối (`L4`)** | `@nexaforge/sdk`, `@nexaforge/adapter-{mock,codex,antigravity,claude-code,gemini,opencode,cursor,ollama}` | Giao diện 10 phương thức `AgentAdapter`, bộ test chuẩn `defineAdapterConformanceSuite` (`@nexaforge/sdk/conformance`), hàng rào khóa `mock` trong môi trường thật (yêu cầu `--allow-mock`), tự động dò tìm CLI trên máy chủ. |
| **Kỹ năng (Skills) & Quy trình (Workflows) (`L2`)** | `@nexaforge/skills`, `@nexaforge/workflows` | 4 kỹ năng ghim mã băm SHA-256 tích hợp sẵn (`code-analyzer`, `tdd-bugfix`, `security-scanner`, `doc-synchronizer`) kèm quét chống prompt-injection, cùng 10 mẫu quy trình DAG đa tác tử (+ 10 bí danh). |
| **Giao diện dòng lệnh Forge CLI (`L5`)** | `@nexaforge/cli` (`apps/cli`) | Đầy đủ 18 lệnh chuẩn + 4 lệnh mở rộng (`approve`, `export`, `budget`, `workspace`, bí danh `studio`), xuất JSON sạch qua `--json`, xuất & xác minh gói kiểm toán (`verify --audit`). |
| **Giao diện Forge Studio & Desktop (`L4`/`L5`)** | `@nexaforge/core`, `@nexaforge/web`, `@nexaforge/desktop` | Máy chủ HTTP+SSE nội bộ `127.0.0.1:7420` xác thực CSPRNG Bearer/HttpOnly cookie, 14 màn hình React 19 (giao diện Sáng/Tối, bảng lệnh `Ctrl+K`), trình khởi chạy cửa sổ Chromium `--app`, và cấu hình Tauri v2 (`src-tauri`). |

---

## 5. Giới hạn hiện tại & Lộ trình phát triển (Minh bạch kỹ thuật)

NexaForge tuân thủ nghiêm ngặt quy tắc trung thực kỹ thuật—tách biệt rõ những gì chạy ngay lập tức và những gì phụ thuộc công cụ máy trạm hoặc lộ trình tiếp theo:

> [!WARNING]
> **Git Worktree KHÔNG phải là hộp cát bảo mật cấp hệ điều hành (Mặc định `T1_RESTRICTED_ENV`):**
> Ở chế độ mặc định, NexaForge tách biệt bản sao mã nguồn bằng Git worktree, lọc biến môi trường và gọi thực thi với `shell: false`. Dù Cổng 2 (`G2_FILE_SCOPE`) và Cổng 5 (`G5_SECURITY_SCAN`) phát hiện và hoàn tác mọi thay đổi trái phép trong kho mã trước khi gộp nhánh, các tiến trình CLI bên thứ ba trong `T1_RESTRICTED_ENV` vẫn chạy dưới quyền tài khoản người dùng hệ điều hành của bạn. Khi làm việc với kho mã không tin cậy, hãy bật cô lập container (`T2_CONTAINER` dùng Docker/Podman) hoặc chạy trong máy ảo riêng. Xem chi tiết tại [`SECURITY.md`](./SECURITY.md).

- **Tự trang bị CLI & Tài khoản cho các Cloud Agent (BYO-CLI):** NexaForge **không** đóng gói kèm tệp thực thi độc quyền, trọng số mô hình hay khóa API của bên thứ ba. Để chạy tác vụ thật với `codex`, `antigravity`, `claude-code`, `gemini`, `opencode` hoặc `cursor`, bạn cần cài đặt và đăng nhập sẵn các CLI đó trên `PATH`. Để chạy thử nghiệm tất định hoặc kiểm thử CI không cần khóa API, hãy dùng cờ `--allow-mock`.
- **Giới hạn tự sửa tệp của Ollama:** Bản thân Ollama (`/api/chat`) là máy chủ suy luận mô hình cục bộ, không có công cụ tự sửa tệp gốc như các coding CLI. `@nexaforge/adapter-ollama` hỗ trợ tự nhiên chế độ không kết nối mạng ngoài (`networkEgress: 'NONE'`) cho phân tích mã nguồn, đánh giá chéo và xuất kết quả có cấu trúc; đồng thời báo cáo trung thực `E_ADAPTER_UNSUPPORTED` đối với tác vụ tự sửa tệp trừ khi người dùng chủ động bật `hostPatchMode` trong cấu hình adapter.
- **Đóng gói tệp cài đặt Tauri v2 gốc yêu cầu Rust (`cargo`):** Gói `apps/desktop` chứa đầy đủ cấu hình Tauri v2 (`src-tauri/tauri.conf.json`, phân quyền và mã Rust) cùng trình khởi chạy ứng dụng Desktop bằng Node/Chromium `--app` không cần Rust (`node apps/desktop/dist/bin.js`). Việc biên dịch ra gói cài đặt `.msi`/`.exe`/`.dmg`/`.AppImage` gốc đòi hỏi cài bộ công cụ Rust (`rustc` + `cargo`); lệnh `node apps/desktop/dist/bin.js --check-tauri --json` sẽ báo cáo trung thực `RUST_TOOLCHAIN_NOT_INSTALLED` nếu máy chưa cài `cargo`.
- **Cảnh báo thử nghiệm `node:sqlite` trên Node.js `v24`:** Node.js `v24.x` in dòng `ExperimentalWarning: SQLite is an experimental feature` ra luồng `stderr` khi mở cơ sở dữ liệu tích hợp. Luồng `stdout` khi dùng `--json` vẫn giữ nguyên định dạng JSON thuần khiết.
- **Lộ trình hướng tới `v1.0` ([`ROADMAP.md`](./ROADMAP.md)):**
  - **Wave 0–4 (Đã hoàn thành & Kiểm chứng độc lập):** Kiến trúc, Mô hình mối đe dọa, 29 gói `L0–L5`, Verifier 8 cổng, Router, SDK + 8 Adapter, Skills/Workflows, CLI 18 lệnh, Forge Studio 14 màn hình và Desktop launcher.
  - **Wave 5 (Đang triển khai):** Kho mẫu `examples/sample-buggy-repo`, kịch bản nghiệm thu 6 phần `M0`, bộ kịch bản đối kháng `S1–S8`, ví dụ mở rộng plugin độc lập và bộ tài liệu/CI mã nguồn mở.
  - **Wave 6 (Tiếp theo):** Kiểm thử đột biến (Stryker mutation testing) cho máy trạng thái và cổng kiểm chứng, mở rộng cấu hình mẫu `T2_CONTAINER`, phát hành gói ký số và cổng nghiệm thu `v1.0.0`.

---

## 6. Hướng dẫn cài đặt đa nền tảng

### Yêu cầu hệ thống
- **Node.js `>= 24.0.0` LTS** (bắt buộc để sử dụng `node:sqlite` WAL + FTS5 tích hợp sẵn và bản vá bảo mật spawn `.cmd` trên Windows)
- **Git `>= 2.43`** (khuyến nghị `>= 2.51` trên Windows)
- **`pnpm@9.15.9`** (kích hoạt qua Corepack có sẵn của Node.js)
- **Cửa sổ dòng lệnh người dùng thường** (NexaForge từ chối chạy tác vụ dưới quyền `Administrator` hoặc `root` theo quy tắc an toàn `SC-PROC-03`)

### Windows (PowerShell 5.1 / PowerShell 7)
```powershell
git clone https://github.com/huyvv533/NexaForge.git
Set-Location NexaForge
corepack enable
corepack prepare pnpm@9.15.9 --activate
pnpm install --frozen-lockfile
pnpm build
node apps/cli/dist/bin.js --version
```

### Linux & macOS (bash / zsh)
```bash
git clone https://github.com/huyvv533/NexaForge.git
cd NexaForge
corepack enable
corepack prepare pnpm@9.15.9 --activate
pnpm install --frozen-lockfile
pnpm build
node apps/cli/dist/bin.js --version
```

> 💡 Xem thêm cách liên kết lệnh toàn cục (`pnpm link --global`), xử lý lỗi ExecutionPolicy trên Windows và cấu hình container trong [`docs/guides/INSTALLATION.md`](./docs/guides/INSTALLATION.md).

---

## 7. Chạy thử nhanh trong 60 giây (Không cần API Key)

Bạn có thể trải nghiệm trọn vẹn luồng khởi tạo, kiểm tra sức khỏe máy trạm, lập kế hoạch DAG, thực thi đa tác tử trên Git worktree cô lập, kiểm chứng 8 cổng và mở Forge Studio ngay trên một kho Git tạm thời với cờ `--allow-mock`.

### Windows PowerShell 5.1
```powershell
# Đứng tại thư mục gốc NexaForge đã chạy `pnpm build`:
$NEXAFORGE_CLI = Join-Path (Get-Location) "apps\cli\dist\bin.js"
$DEMO_DIR = Join-Path ([System.IO.Path]::GetTempPath()) "nexaforge-demo"
New-Item -ItemType Directory -Force -Path $DEMO_DIR | Out-Null
git -C $DEMO_DIR init -b main
git -C $DEMO_DIR config user.email "demo@example.local"
git -C $DEMO_DIR config user.name "NexaForge Demo"
Set-Content -Path (Join-Path $DEMO_DIR "README.md") -Value "# Demo Repo" -Encoding UTF8
git -C $DEMO_DIR add README.md
git -C $DEMO_DIR commit -m "chore: initial commit"

# 1. Khởi tạo .nexaforge/config.json và cơ sở dữ liệu SQLite WAL
node $NEXAFORGE_CLI init --dir $DEMO_DIR

# 2. Chẩn đoán môi trường máy trạm, SQLite WAL+FTS5, Git và các CLI
node $NEXAFORGE_CLI doctor --dir $DEMO_DIR

# 3. Xem trước đồ thị kế hoạch DAG phi chu trình
node $NEXAFORGE_CLI plan "Audit repository health" --workflow code-review --dir $DEMO_DIR

# 4. Thực thi phiên chạy tất định kèm 8 cổng kiểm chứng (chế độ mock)
node $NEXAFORGE_CLI run "Audit repository health" --mode analysis-only --allow-mock --allow-dirty --dir $DEMO_DIR

# 5. Xem trạng thái phiên chạy và kiểm tra máy chủ Forge Studio (127.0.0.1:7420)
node $NEXAFORGE_CLI status --dir $DEMO_DIR
node $NEXAFORGE_CLI dashboard --dir $DEMO_DIR --no-open --once --json
```

### Linux & macOS
```bash
NEXAFORGE_CLI="$(pwd)/apps/cli/dist/bin.js"
DEMO_DIR="$(mktemp -d)"
git -C "$DEMO_DIR" init -b main
git -C "$DEMO_DIR" config user.email "demo@example.local"
git -C "$DEMO_DIR" config user.name "NexaForge Demo"
printf "# Demo Repo\n" > "$DEMO_DIR/README.md"
git -C "$DEMO_DIR" add README.md
git -C "$DEMO_DIR" commit -m "chore: initial commit"

node "$NEXAFORGE_CLI" init --dir "$DEMO_DIR"
node "$NEXAFORGE_CLI" doctor --dir "$DEMO_DIR"
node "$NEXAFORGE_CLI" plan "Audit repository health" --workflow code-review --dir "$DEMO_DIR"
node "$NEXAFORGE_CLI" run "Audit repository health" --mode analysis-only --allow-mock --allow-dirty --dir "$DEMO_DIR"
node "$NEXAFORGE_CLI" status --dir "$DEMO_DIR"
node "$NEXAFORGE_CLI" dashboard --dir "$DEMO_DIR" --no-open --once --json
```

> **Lưu ý về định tuyến CLI trên máy trạm:** Nếu máy bạn đã cài sẵn các CLI thật (`codex`, `agy`, `claude`, v.v.) trên `PATH`, `ForgeRouter` sẽ ưu tiên chọn adapter thật thay vì `mock`; trên máy chưa cài cloud CLI nào, cờ `--allow-mock` sẽ định tuyến thẳng vào bộ `mock` tất định tích hợp sẵn.

Để mở giao diện đồ họa **Forge Studio** trực tiếp trên trình duyệt, hãy bỏ cờ `--once` và `--no-open`:
```bash
node apps/cli/dist/bin.js dashboard --dir "$DEMO_DIR"
```

Xem hướng dẫn chi tiết về kiểm tra tác vụ, đọc báo cáo 8 cổng, tìm kiếm bộ nhớ FTS5 và xuất gói kiểm toán SHA-256 tại [`docs/guides/QUICKSTART.md`](./docs/guides/QUICKSTART.md).

---

## 8. Tích hợp các AI Coding Agent thực tế

NexaForge tự động dò tìm các AI CLI đã cài trên `PATH` của bạn một cách an toàn (`shell: false`, không bao giờ gọi `.ps1` shim trên Windows). Kiểm tra danh sách công cụ sẵn có bằng lệnh:

```bash
node apps/cli/dist/bin.js agents list
node apps/cli/dist/bin.js agents check
```

| Mã Adapter | Công cụ / Runtime hỗ trợ | Tệp thực thi dò tìm (`Win32` / `POSIX`) | Kết nối mạng | Ghi chú & Hồ sơ năng lực |
|---|---|---|---|---|
| `codex` | OpenAI Codex CLI | `codex.exe`, `codex.cmd` / `codex` | `PROVIDER_API` | Dùng phiên `codex login` hoặc `OPENAI_API_KEY` sẵn có của người dùng; hỗ trợ luồng sự kiện JSONL. |
| `antigravity` | Google Antigravity CLI | `agy.exe`, `agy.cmd` / `agy` | `PROVIDER_API` | Gọi qua cờ dòng lệnh công khai `stream-json` / giao thức chuẩn ACP stdio. |
| `claude-code` | Anthropic Claude Code CLI | `claude.exe`, `claude.cmd` / `claude` | `PROVIDER_API` | Dùng phiên đăng nhập `claude` cục bộ; hỗ trợ cả vai trò `AUTHOR` và `REVIEWER`. |
| `gemini` | Google Gemini CLI | `gemini.exe`, `gemini.cmd` / `gemini` | `PROVIDER_API` | Chạy chế độ không tương tác xuất luồng JSON chuẩn. |
| `opencode` | OpenCode CLI | `opencode.exe`, `opencode.cmd` / `opencode` | `PROVIDER_API` | Thực thi qua `opencode run --format json`. |
| `cursor` | Cursor Agent CLI | `cursor-agent.exe`, `cursor-agent.cmd` / `cursor-agent` | `PROVIDER_API` | Khởi chạy `cursor-agent`; khai báo trung thực `UNSUPPORTED` cho các chỉ số chi phí chưa được CLI gốc cung cấp. |
| `ollama` | Ollama Local Runtime | `ollama.exe` / `ollama` + `http://127.0.0.1:11434` | `NONE` | Hoàn toàn nội bộ (`LOCAL_ONLY`). Tối ưu cho `ANALYSIS` & `REVIEW`; tự sửa tệp cần bật rõ `hostPatchMode`. |
| `mock` | Adapter Kiểm thử / Demo tất định | Tích hợp sẵn (`@nexaforge/adapter-mock`) | `NONE` | Bị khóa trong môi trường thực tế trừ khi truyền `--allow-mock` hoặc đặt `NEXAFORGE_ENV=test\|demo`. |

Nếu bạn muốn tích hợp thêm một công cụ AI nội bộ mà không cần sửa đổi `@nexaforge/core`, hãy xem [Hướng dẫn phát triển Adapter](./docs/guides/ADAPTER_DEVELOPMENT.md).

---

## 9. Sơ đồ Kiến trúc Hệ thống & Phân tầng

### 9.1 Kiến trúc Monorepo 6 Tầng Phi Chu Trình (`L0`–`L5`)

Mọi phụ thuộc nội bộ trong NexaForge bắt buộc tuân theo thứ tự `tier(gói_nhập) > tier(gói_được_nhập)` và được kiểm tra tự động bằng `node scripts/check-dep-graph.mjs`:

```mermaid
flowchart TD
    subgraph L5["Tầng 5 — Giao diện Người dùng (apps/*)"]
        CLI["@nexaforge/cli (18 Lệnh chuẩn + 4 Lệnh mở rộng)"]
        WEB["@nexaforge/web (Forge Studio · 14 Màn hình · Sáng/Tối)"]
        DSK["@nexaforge/desktop (Chromium App Launcher + Tauri v2 Shell)"]
    end

    subgraph L4["Tầng 4 — Mặt tiền Điều phối, SDK & 8 Bộ kết nối"]
        CORE["@nexaforge/core (ForgeOrchestrator + Máy chủ 127.0.0.1:7420 HTTP/SSE)"]
        ADP["@nexaforge/adapter-* (mock, codex, antigravity, claude-code, gemini, opencode, cursor, ollama)"]
        SDK["@nexaforge/sdk (SDK AgentAdapter 10 phương thức + Bộ test chuẩn)"]
    end

    subgraph L3["Tầng 3 — Động cơ Quyết định & Cổng kiểm chứng tất định"]
        SCH["@nexaforge/scheduler (Máy 13 trạng thái, DAG Kahn, Lease, Phục hồi)"]
        RTR["@nexaforge/router (Chấm điểm minh bạch, Chính sách & Dự phòng Quota)"]
        VER["@nexaforge/verifier (8 Cổng G1..G8 & 5 Cấp độ xác thực)"]
    end

    subgraph L2["Tầng 2 — Các phân hệ nghiệp vụ"]
        WSP["@nexaforge/workspace (Git Worktree, Khóa tệp, Kiểm tra Merge-Tree)"]
        SBX["@nexaforge/sandbox (Giám sát tiến trình T1, Diệt cây PID, T2 tùy chọn)"]
        MEM["@nexaforge/memory (Tìm kiếm SQLite FTS5 & Bàn giao sạch bí mật)"]
        BUD["@nexaforge/budget (Sổ cái ngân sách & Tự động tạm dừng)"]
        BMK["@nexaforge/benchmark (13 Hạng mục & Điểm cận dưới Wilson 95%)"]
        SKL["@nexaforge/skills (Kỹ năng ghim mã băm SHA-256)"]
        WFL["@nexaforge/workflows (10 Mẫu quy trình DAG đa tác tử)"]
        REG["@nexaforge/registry (Hồ sơ Agent & Năng lực thực thi)"]
    end

    subgraph L1["Tầng 1 — Hạ tầng nền tảng"]
        DB["@nexaforge/database (node:sqlite WAL & Chuỗi băm sự kiện SHA-256)"]
        BUS["@nexaforge/event-bus (Bus sự kiện định kiểu sau giao dịch)"]
        SEC["@nexaforge/security (Bảo vệ đường dẫn, Safe Spawn, Lọc 17 mẫu bí mật)"]
        TEL["@nexaforge/telemetry (Nhật ký ẩn bí mật · TẮT Telemetry ngoài)"]
    end

    subgraph L0["Tầng 0 — Hợp đồng lõi"]
        CON["@nexaforge/contracts (Schema Zod, Trạng thái, Mã lỗi, ULID)"]
    end

    CLI --> CORE
    WEB -->|"HTTP + SSE (127.0.0.1:7420)"| CORE
    DSK --> WEB & CORE
    CORE --> SCH & RTR & VER & ADP & SDK
    ADP --> SDK & SBX & SEC & TEL & CON
    SDK --> SEC & TEL & CON
    SCH --> WSP & BUD & REG & DB & BUS & SEC & TEL & CON
    RTR --> BMK & BUD & REG & MEM & DB & SEC & TEL & CON
    VER --> WSP & SBX & SKL & DB & BUS & SEC & TEL & CON
    WSP & SBX & MEM & BUD & BMK & SKL & WFL & REG --> DB & BUS & SEC & TEL & CON
    DB & BUS & SEC & TEL --> CON
```

### 9.2 Chu trình Điều phối & Kiểm chứng 8 Cổng

```mermaid
sequenceDiagram
    participant Dev as Lập trình viên (CLI / Studio)
    participant Core as @nexaforge/core
    participant Sched as @nexaforge/scheduler
    participant Router as @nexaforge/router
    participant Work as @nexaforge/workspace
    participant Author as Agent Tác giả (Worktree)
    participant Review as Agent Đánh giá (reviewer != author)
    participant Verify as @nexaforge/verifier (G1..G8)
    participant SQLite as SQLite WAL + Chuỗi băm

    Dev->>Core: nexaforge run (mục tiêu / --workflow)
    Core->>Sched: Kiểm tra DAG phi chu trình & nạp tác vụ gốc
    Sched->>SQLite: BEGIN IMMEDIATE (CREATED -> PLANNED -> QUEUED)
    Sched->>Router: Chấm điểm chọn Agent tác giả + kiểm tra trần ngân sách
    Sched->>SQLite: Cấp khóa thuê bao nguyên tử (QUEUED -> ASSIGNED, fencing_token++)
    Core->>Work: Tạo Git worktree cô lập (.nexaforge/worktrees/<wt_id>)
    Core->>Author: executeTask() trong môi trường hạn chế (shell: false)
    Author-->>Core: Thoát mã 0 + sửa tệp (tuyên bố của agent chỉ ở Cấp 0)
    Core->>Work: Đóng băng worktree & trích xuất bản Diff đã lọc bí mật
    Core->>Review: Đánh giá chéo chỉ-đọc bởi Agent độc lập
    Review-->>Core: Báo cáo ReviewReport có cấu trúc
    Core->>Verify: Chạy 8 Cổng G1..G8 (bằng chứng chạy, phạm vi tệp, test thật, hồi quy, quét bảo mật, review, AC)
    alt G8 == ACCEPT (Rủi ro LOW/MEDIUM)
        Verify->>Work: Kiểm tra xung đột git merge-tree -> gộp nguyên tử vào nhánh tích hợp
        Verify->>SQLite: VERIFYING -> COMPLETED + nối mắt xích SHA-256
    else G8 == ACCEPT (Rủi ro HIGH/CRITICAL hoặc cổng APPROVAL_GATE)
        Verify->>SQLite: VERIFYING -> AWAITING_APPROVAL (chờ người duyệt)
    else G8 == REWORK (còn lượt thử lại)
        Verify->>Work: Hủy bỏ & dọn sạch worktree lỗi
        Verify->>SQLite: Lưu gói HandoffPackage sạch bí mật -> RETRYING
    else G8 == REJECT hoặc hết lượt thử
        Verify->>Work: Hủy bỏ & dọn sạch worktree lỗi
        Verify->>SQLite: VERIFYING -> FAILED (nhánh gốc an toàn tuyệt đối)
    end
```

---

## 10. Đóng góp cho dự án

Chúng tôi hoan nghênh mọi đóng góp tuân thủ nguyên tắc phòng sạch (`clean-room`)—từ bộ kết nối AI agent mới, kỹ năng ghim mã băm, mẫu quy trình DAG đa tác tử, vá lỗi, gia cố bảo mật cho tới cải thiện tài liệu!

1. Đọc kỹ [`CONTRIBUTING.md`](./CONTRIBUTING.md) để nắm quy chuẩn cấp phép `Apache-2.0`, tiêu chuẩn TypeScript nghiêm ngặt (`không dùng any`, `không dùng @ts-ignore`, `không dùng vi.mock()`) và danh sách kiểm tra 8 cổng trước khi gửi PR.
2. Tham khảo [`CODE_OF_CONDUCT.md`](./CODE_OF_CONDUCT.md) (Quy tắc ứng xử Contributor Covenant v2.1) và [`SECURITY.md`](./SECURITY.md).
3. Chạy đầy đủ các cổng kiểm tra chất lượng cục bộ trước khi mở Pull Request:
   ```bash
   pnpm check:deps
   pnpm check:quality
   pnpm build
   pnpm typecheck
   pnpm test
   ```

---

## Giấy phép & Tuyên bố Nhãn hiệu

Bản quyền © 2026 Tập thể đóng góp NexaForge (NexaForge Contributors). Phát hành theo [**Giấy phép Apache, Phiên bản 2.0 (`Apache-2.0`)**](./LICENSE). Xem [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md) để biết thông tin bản quyền của các thư viện phụ thuộc.

**Tuyên bố miễn trừ nhãn hiệu:** NexaForge là dự án mã nguồn mở độc lập, không liên kết, không được tài trợ hay chứng thực bởi OpenAI, Anthropic, Google, Anysphere (Cursor), OpenCode, Ollama hoặc bất kỳ nhà cung cấp công cụ bên thứ ba nào được nhắc tên nhằm mục đích mô tả khả năng tương thích của bộ kết nối (adapter). Mọi tên sản phẩm, biểu trưng và nhãn hiệu thuộc quyền sở hữu của từng chủ sở hữu tương ứng.
