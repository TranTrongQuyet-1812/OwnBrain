import type { Messages } from "./en.js";

export const vi: Messages = {
  cliUsage: [
    "Cách dùng: ownbrain <lệnh> [tùy chọn]",
    "",
    "Các lệnh:",
    "  start          Chạy MCP Streamable HTTP server (mặc định: 127.0.0.1:3777)",
    "  stdio          Chạy MCP server qua stdio (chế độ admin cục bộ)",
    "  backup         Sao lưu SQLite an toàn khi đang chạy WAL và xoay vòng bản cũ",
    "  export         Xuất ký ức ra file JSON quyền 0600 có kiểm tra lại (SQLite cục bộ hoặc HTTP/D1)",
    "  restore        Phục hồi file JSON vào kho đích trống (khóa an toàn, tiếp tục sau gián đoạn, đối chiếu)",
    "  init-client    Sinh cấu hình MCP cho Antigravity, Claude Code hoặc Cursor",
    "  migrate-tencent Chuyển dữ liệu từ Tencent Memory vectors.db sang OwnBrain",
    "  token create   Tạo token thiết bị mới",
    "  token list     Liệt kê token thiết bị (không in token hay hash)",
    "  token revoke   Thu hồi token thiết bị theo ID",
    "  init-admin     Khởi tạo token admin đầu tiên (chặn nếu đã có admin đang hoạt động)",
    "",
    "Tùy chọn chung:",
    "  --db <đường dẫn>  Đường dẫn SQLite (mặc định: ~/.ownbrain/brain.db)",
    "  --lang <en|vi>    Đổi ngôn ngữ hiển thị (mặc định: OWNBRAIN_LANG hoặc ngôn ngữ máy)",
    "  -h, --help        Xem hướng dẫn",
  ].join("\n"),
  startUsage: [
    "Cách dùng: ownbrain start [--host <địa chỉ>] [--port <cổng>] [--public-url <url>] [--origins <o1,o2>] [--db <đường dẫn>] [--lang <en|vi>]",
    "",
    "Khởi chạy OwnBrain MCP Streamable HTTP & Web UI API server stateless.",
    "Mặc định chỉ nghe trên 127.0.0.1:3777 (đổi bằng --host/--port hoặc OWNBRAIN_HOST/OWNBRAIN_PORT).",
    "Khi chạy sau reverse proxy TLS (Tailscale serve, cloudflared, nginx), đặt --public-url hoặc OWNBRAIN_PUBLIC_URL bằng URL HTTPS bên ngoài.",
  ].join("\n"),
  invalidPort: "Giá trị --port không hợp lệ: {port}. Phải là số nguyên từ 0 đến 65535.",
  invalidPublicUrl:
    "Giá trị --public-url / OWNBRAIN_PUBLIC_URL không hợp lệ: {url}. Phải là URL http:// hoặc https:// hợp lệ.",
  startListening: "OwnBrain MCP HTTP server đang lắng nghe tại http://{host}:{port}/mcp",
  startNoTokensHint:
    'Cảnh báo: Chưa có token thiết bị nào đang hoạt động. Hãy tạo token trước bằng: ownbrain token create --name "home-pc" --scenes "*" --permissions admin',
  startPublicWarning:
    "CẢNH BÁO BẢO MẬT (chế độ công khai / public): Endpoint đang mở ra internet. Lộ token là lộ ký ức trong phạm vi token đó; nhà cung cấp hạ tầng về mặt kỹ thuật đọc được dữ liệu; Secret Guard không thể bắt mọi bí mật. Không dùng token admin trên máy chung.",
  stdioUsage: [
    "Cách dùng: ownbrain stdio [--db <đường dẫn>] [--lang <en|vi>]",
    "",
    "Khởi chạy OwnBrain MCP server qua stdin/stdout (chế độ admin cục bộ).",
    "stdout chỉ dành cho giao thức MCP JSON-RPC.",
  ].join("\n"),
  unsupportedNodeVersion:
    "Phiên bản Node.js không được hỗ trợ: {version}. OwnBrain cần Node.js 22.16.0+ (nhánh 22.x) hoặc 24.0.0+ có sẵn SQLite FTS5.",
  missingSqliteFts5:
    "Môi trường Node.js hiện tại ({version}) không có SQLite FTS5 tích hợp. OwnBrain cần Node.js 22.16.0+ (nhánh 22.x) hoặc 24.0.0+.",
  tokenUsage: [
    "Cách dùng:",
    "  ownbrain token create --name <tên> --scenes <s1,s2> --permissions <read|read_write|admin> [--expires <4h|7d|ISO>] [--sql] [--db <đường dẫn>]",
    "  ownbrain token list [--db <đường dẫn>]",
    "  ownbrain token revoke <id> [--db <đường dẫn>]",
    "  ownbrain init-admin [--name <tên>] [--expires <4h|7d|ISO>] [--db <đường dẫn>]",
  ].join("\n"),
  initAdminUsage: [
    "Cách dùng: ownbrain init-admin [--name <tên>] [--expires <4h|7d|ISO>] [--db <đường dẫn>] [--lang <en|vi>]",
    "",
    'Khởi tạo token admin đầu tiên (--name mặc định "admin", --scenes "*", --permissions admin, mặc định vĩnh viễn trừ khi truyền --expires).',
    "Từ chối tạo mới nếu trong DB đã có token admin đang hoạt động.",
  ].join("\n"),
  initAdminAlreadyExists:
    "Từ chối: đã có token admin đang hoạt động ({id}: {name}). Hãy mở Web Dashboard, chạy `ownbrain token create`, hoặc thu hồi token cũ bằng `ownbrain token revoke {id}` trước.",
  unknownCommand: "Không nhận diện được lệnh: {command}",
  unknownSubcommand: "Không nhận diện được lệnh con của token: {subcommand}",
  unknownOption: "Tùy chọn không hợp lệ: {option}",
  invalidArguments: "Tham số không hợp lệ: {detail}",
  missingRequiredOption: "Thiếu tham số bắt buộc: {option}",
  missingTokenId: "Thiếu ID token. Cách dùng: ownbrain token revoke <id>",
  invalidPermissions:
    "Giá trị --permissions không hợp lệ. Chỉ nhận: read, read_write, admin.",
  emptyScenes: "--scenes phải có ít nhất một tên scene hợp lệ.",
  invalidExpiryFormat:
    "Giá trị --expires không hợp lệ. Dùng thời lượng như 30m, 4h, 7d hoặc thời gian ISO-8601 có múi giờ.",
  expiryMustBeFuture: "Thời hạn của token phải nằm trong tương lai.",
  nonAdminRequiresExpiry:
    "Token không phải admin (read, read_write) bắt buộc phải có thời hạn (--expires).",
  adminRequiresWildcardScenes:
    'Token admin bắt buộc dùng --scenes "*". Muốn giới hạn scene hãy dùng quyền read hoặc read_write.',
  tokenNameContainsSecret:
    "Bị từ chối: tên token có chứa chuỗi trông giống bí mật.",
  validationFailed: "Dữ liệu không hợp lệ: {detail}",
  tokenCreatedHeader: "Đã tạo token thiết bị:",
  tokenCreatedWarning:
    "QUAN TRỌNG: Hãy sao chép token này ngay. Token chỉ hiển thị đúng một lần và không lưu dạng thô.",
  tokenFieldId: "ID",
  tokenFieldName: "Tên",
  tokenFieldPermissions: "Quyền",
  tokenFieldScenes: "Scene cho phép",
  tokenFieldExpires: "Hết hạn",
  tokenFieldLastUsed: "Dùng gần nhất",
  tokenFieldStatus: "Trạng thái",
  tokenFieldToken: "Token",
  tokenNoExpiry: "không giới hạn",
  tokenNeverUsed: "chưa dùng",
  tokenStatusActive: "đang hoạt động",
  tokenStatusExpired: "đã hết hạn",
  tokenStatusRevoked: "đã thu hồi",
  tokenListEmpty:
    'Chưa có token thiết bị nào. Tạo mới bằng: ownbrain token create --name "home-pc" --scenes "*" --permissions admin',
  tokenRevokedSuccess: "Đã thu hồi token thiết bị: {id}",
  tokenRevokeNotFound:
    "Không tìm thấy token hoặc token đã bị thu hồi trước đó: {id}",
  backupUsage: [
    "Cách dùng: ownbrain backup [--db <đường dẫn>] [--out <thư mục>] [--keep <N>] [--lang <en|vi>]",
    "",
    "Tạo bản sao lưu SQLite nhất quán ngay cả khi đang chạy WAL và giữ lại N bản gần nhất (mặc định: 14).",
  ].join("\n"),
  backupSourceNotFound: "Không tìm thấy file cơ sở dữ liệu: {path}",
  backupFailed: "Sao lưu thất bại: {detail}",
  invalidKeepCount: "Giá trị --keep không hợp lệ: {keep}. Phải là số nguyên >= 1.",
  backupCreated: "Đã tạo bản sao lưu: {path} (giữ tối đa {keep} bản, đã dọn {pruned} bản cũ).",
  backupPlaintextWarning:
    "LƯU Ý BẢO MẬT: File sao lưu chứa ký ức dạng thô (chưa mã hóa). Hãy cất kỹ (quyền 0600, mã hóa nếu lưu ngoài máy) và tuyệt đối không đưa lên git.",
  initClientUsage: [
    "Cách dùng: ownbrain init-client --client <antigravity|claude-code|cursor|all> [--mode <stdio|http>] [--url <url>] [--cf-access] [--dir <thư mục>] [--db <đường dẫn>] [--install-rules] [--global] [--lang <en|vi>]",
    "",
    "Sinh file cấu hình MCP cho client AI mà không bao giờ ghi đè file có sẵn của người dùng.",
    "Thêm --cf-access cùng --mode http để sinh sẵn 3 header cho Cloudflare Zero Trust Service Token.",
    "Thêm --install-rules để cài thêm khối rule OwnBrain và SKILL.md (thêm --global để cài cấp người dùng).",
  ].join("\n"),
  invalidClientTarget:
    "Giá trị --client không hợp lệ: {client}. Chỉ nhận: antigravity, claude-code, cursor, all.",
  invalidTransportMode:
    "Giá trị --mode không hợp lệ: {mode}. Chỉ nhận: stdio, http.",
  cfAccessRequiresHttpMode:
    "Tùy chọn --cf-access chỉ dùng cùng --mode http.",
  globalRequiresInstallRules:
    "Tùy chọn --global phải đi kèm --install-rules.",
  initClientCreated: "Đã tạo cấu hình {client}: {path}",
  initClientSkippedExisting:
    "Giữ nguyên file cấu hình {client} có sẵn ({path}). Đã ghi đoạn mẫu cần gộp tại: {examplePath}",
  initClientRuleCreated: "Đã tạo file rule cho {client}: {path}",
  initClientRuleUpToDate: "File rule cho {client} đã đúng phiên bản mới nhất (không đổi): {path}",
  initClientRuleUpdated:
    "Đã cập nhật khối OwnBrain trong file rule {client}: {path} (bản sao lưu: {backupPath} — lưu ý không commit file .bak lên git)",
  initClientRuleInvalidEncoding:
    "Đã dừng: {path} không phải tệp UTF-8 hợp lệ (hoặc chứa byte NUL/UTF-16). Giữ nguyên file gốc; hãy chuyển sang UTF-8 trước khi chạy lại.",
  initClientRuleCorrupted:
    "Đã dừng: khối marker OwnBrain trong {path} bị hỏng ({reason}). Hãy kiểm tra cặp <!-- ownbrain:start --> / <!-- ownbrain:end --> trước khi chạy lại.",
  initClientSkillCreated: "Đã cài skill cho {client}: {path}",
  initClientSkillUpToDate: "Skill cho {client} đã đúng phiên bản mới nhất: {path}",
  initClientSkillConflict:
    "Giữ nguyên skill {client} hiện có ({path}) vì nội dung khác bản mẫu. Hãy tự rà soát hoặc cập nhật thủ công.",
  initClientCursorGlobalNote:
    "Lưu ý cho Cursor cấp người dùng: Cursor quản lý User Rules trong Cursor Settings -> Rules (Customize > Rules). Bản sẵn để dán đã được ghi tại: {path}",
  initClientHttpHint:
    "Bước tiếp theo: thay <YOUR_OWNBRAIN_TOKEN> bằng token tạo từ `ownbrain token create`. CẢNH BÁO: khi đã điền token thật vào `.mcp.json` (hoặc file cấu hình client), tuyệt đối không commit file đó lên git.",
  initClientCfAccessHint:
    "Cloudflare Zero Trust: thay thêm <YOUR_CF_ACCESS_CLIENT_ID> và <YOUR_CF_ACCESS_CLIENT_SECRET> (CF-Access-Client-Id / CF-Access-Client-Secret) bằng Service Token tạo trong Cloudflare Zero Trust -> Access -> Service Auth.",
  migrateTencentUsage: [
    "Cách dùng: ownbrain migrate-tencent <đường-dẫn-vectors.db> [--dry-run] [--scene-map <file.json>] [--db <db-đích>] [--lang <en|vi>]",
    "",
    "Mở file nguồn `vectors.db` ở chế độ chỉ đọc, ánh xạ dữ liệu `l1_records`, lọc trùng và kiểm tra Secret Guard trước khi nhập vào OwnBrain.",
  ].join("\n"),
  migrateTencentMissingSource:
    "Thiếu đường dẫn file nguồn. Cách dùng: ownbrain migrate-tencent <đường-dẫn-vectors.db> [--dry-run] [--scene-map <file.json>]",
  migrateTencentSourceNotFound: "Không tìm thấy file cơ sở dữ liệu nguồn: {path}",
  migrateTencentInvalidSource: "File Tencent Memory không hợp lệ: {detail}",
  migrateTencentSceneMapNotFound: "Không tìm thấy file --scene-map: {path}",
  migrateTencentSceneMapInvalid: "File --scene-map không hợp lệ: {detail}",
  migrateTencentDryRunHeader: "Chuyển dữ liệu Tencent Memory (CHẠY THỬ --dry-run — không ghi dữ liệu):",
  migrateTencentCompleteHeader: "Hoàn tất chuyển dữ liệu Tencent Memory:",
  migrateTencentPaths: "Nguồn: {source}\nĐích: {target}",
  migrateTencentSummaryDryRun:
    "Tổng kết: Tổng nguồn: {total} = Dự kiến nhập: {imported} + Trùng: {duplicates} + Bị chặn: {blocked}",
  migrateTencentSummaryApplied:
    "Tổng kết: Tổng nguồn: {total} = Đã nhập: {imported} + Trùng: {duplicates} + Bị chặn: {blocked}",
  migrateTencentRemappedScenes:
    "Đã áp dụng --scene-map cho {count} bản ghi.",
  migrateTencentScenesHeader: "Danh sách scene (sau khi ánh xạ):",
  migrateTencentMappedTypes: "Các loại ký ức cũ đã ánh xạ: {mappings}",
  migrateTencentBlockedHeader:
    "Danh sách ID bản ghi bị chặn (không nhập; ẩn nội dung để đảm bảo an toàn):",
  migrateTencentSameSourceTarget:
    "Từ chối chuyển dữ liệu: file DB đích ({path}) trùng với chính DB nguồn. Hãy chọn một đường dẫn đích khác bằng --db hoặc OWNBRAIN_DB_PATH.",
  exportUsage: [
    "Cách dùng: ownbrain export --out <file.json> [--db <đường dẫn> | --url <url> --token <token>] [--scene <scene>] [--lang <en|vi>]",
    "",
    "Xuất ký ức từ SQLite cục bộ hoặc server OwnBrain từ xa (HTTP/Workers D1) ra file JSON quyền 0600 và đọc lại kiểm tra tính hợp lệ.",
    "Có thể đặt biến môi trường OWNBRAIN_TOKEN thay cho --token.",
  ].join("\n"),
  exportMutuallyExclusiveTarget:
    "Chỉ chọn một trong hai: --db (cục bộ) hoặc --url (từ xa), không dùng đồng thời.",
  exportSameAsSourceDb:
    "Từ chối: đường dẫn --out ({path}) trùng với chính file SQLite nguồn. Hãy chọn đường dẫn file xuất khác.",
  exportOutputExists:
    "Từ chối: file đích đã tồn tại ({path}). Hãy chọn đường dẫn mới để tránh ghi đè bản sao lưu sẵn có.",
  remoteTokenRequired:
    "Dùng --url yêu cầu token admin qua --token hoặc biến môi trường OWNBRAIN_TOKEN.",
  exportFailed: "Xuất dữ liệu thất bại: {detail}",
  exportVerifyFailed:
    "File vừa xuất không vượt qua bước đọc lại kiểm tra toàn vẹn: {detail}",
  exportComplete:
    "Xuất dữ liệu thành công: {path} (tổng: {total}, đang hiệu lực: {active}, đã thay thế: {superseded}, snapshot_hash: {hash}).",
  exportCrossSceneLinkWarning:
    "Cảnh báo: có {count} liên kết superseded_by trỏ sang ký ức ngoài phạm vi --scene này; khi phục hồi toàn phần cần có đủ bản ghi đích trong file.",
  exportPlaintextWarning:
    "LƯU Ý BẢO MẬT: File xuất chứa ký ức dạng thô (chưa mã hóa). Giữ quyền 0600, mã hóa khi lưu ngoài máy và không commit lên git.",
  restoreUsage: [
    "Cách dùng:",
    "  ownbrain restore <file.json> [--db <đường dẫn> | --url <url> --token <token>] [--source-db <đường dẫn> | --source-url <url> --source-token <token>] [--source-scene <scene>] [--batch-size <N>] [--max-batch-bytes <N>] [--standalone]",
    "  ownbrain restore status [--db <đường dẫn> | --url <url> --token <token>]",
    "  ownbrain restore finalize [--standalone | --source-db <đường dẫn> | --source-url <url> --source-token <token>] [--db <đường dẫn> | --url <url> --token <token>]",
    "  ownbrain restore abort --confirm [--db <đường dẫn> | --url <url> --token <token>]",
    "",
    "Phục hồi file JSON OwnBrain vào kho đích TRỐNG B theo lô: tiền kiểm trước khi khóa, tiếp tục sau gián đoạn, đối chiếu toàn vẹn và kiểm tra nguồn A.",
    "Phân biệt Restore với Merge: `ownbrain restore` yêu cầu kho đích trống và hỗ trợ file lớn chia lô (đã kiểm cục bộ tới 20.001 mục trên SQLite và D1 cục bộ). Muốn gộp vào kho đã có dữ liệu, dùng Merge (`import_memory` / `/api/import`, trần 20.000 mục/lần gọi; giới hạn truyền MCP là 2 MiB).",
    "Giới hạn mỗi lô: mặc định 1.000 mục (--batch-size: 1–2.000) và 1.500.000 byte JSON UTF-8 (--max-batch-bytes: 4.096–3.500.000 byte; trần thân HTTP mỗi chunk là 4 MiB).",
    "Có thể truyền token qua OWNBRAIN_TOKEN (đích B) và OWNBRAIN_SOURCE_TOKEN (nguồn A). Nguồn A không bao giờ bị sửa hay tắt; chủ dự án tự quyết định khi nào ngừng A.",
    "Lưu ý: `--standalone` chỉ xác nhận kho đích B khớp file xuất (không xác minh nguồn A).",
  ].join("\n"),
  restoreMutuallyExclusiveSource:
    "Chỉ chọn một trong hai: --source-db hoặc --source-url, không dùng đồng thời.",
  restoreSameSourceTarget:
    "Từ chối phục hồi: kho đích ({path}) trùng với chính file DB nguồn. Hãy chọn đường dẫn kho đích riêng bằng --db hoặc OWNBRAIN_DB_PATH.",
  restoreSourceTokenRequired:
    "Dùng --source-url yêu cầu token admin của nguồn qua --source-token hoặc biến môi trường OWNBRAIN_SOURCE_TOKEN.",
  restoreFileNotFound: "Không tìm thấy file phục hồi: {path}",
  restoreInvalidJson: "File phục hồi không phải JSON hợp lệ: {detail}",
  restorePrecheckFailedHeader:
    "Đã dừng TRƯỚC KHI khóa kho đích — file xuất không đạt kiểm tra trước:",
  restoreStatusNone: "Hiện không có phiên phục hồi nào đang hoạt động trên kho đích.",
  restoreStatusActive:
    "Phiên phục hồi đang chạy {id}: lô {next}/{totalBatches} (tổng mục: {totalItems}, batch_size: {batchSize}, max_batch_bytes: {maxBatchBytes}, require_source_check: {requireSourceCheck}, updated_at: {updatedAt}). Kho đích đang KHÓA truy cập bình thường.",
  restoreAbortNeedsConfirm:
    "Từ chối: cần truyền --confirm để hủy phiên phục hồi đang chạy và xóa các ký ức dở dang (token thiết bị vẫn giữ nguyên).",
  restoreAborted:
    "Đã hủy phiên phục hồi {id}. Đã dọn ký ức phục hồi dở dang, giữ nguyên token thiết bị và mở khóa kho đích.",
  restoreVerifyMismatch:
    "Đối chiếu kho đích thất bại khi đang khóa: {reasons}. Hãy chạy tiếp `ownbrain restore <file.json>` hoặc hủy bằng `ownbrain restore abort --confirm`.",
  restoreScopeFullStore: "toàn kho",
  restoreScopeScene: 'scene "{scene}"',
  restoreCompleteSourceVerified:
    "Phục hồi hoàn tất và đã mở khóa kho đích B ({total} ký ức, snapshot_hash: {hash}). Kho đích B khớp file xuất và nguồn A ({scope}) được xác nhận không đổi lúc {checkedAt}. Nguồn A không bị sửa hay tắt — bạn tự quyết định khi nào chuyển nơi ghi sang B và ngừng A.",
  restoreCompleteStandalone:
    "Phục hồi hoàn tất và đã mở khóa kho đích B ({total} ký ức, snapshot_hash: {hash}). Chỉ xác nhận kho đích B khớp file xuất (phục hồi độc lập, không đối chiếu nguồn A và không tác động nguồn A).",
  restoreLockedSourceChanged:
    "Kho đích B khớp file xuất nhưng VẪN ĐANG KHÓA vì nguồn A đã thay đổi sau thời điểm export (kỳ vọng: {expected}, thực tế nguồn A: {actual}). Để chốt bản khớp hoàn toàn với A: (1) tạm dừng ghi ở nguồn A, (2) chạy `ownbrain restore abort --confirm` đúng kho đích B, (3) xuất A sang tên file MỚI, rồi (4) chạy lại `ownbrain restore` có đối chiếu nguồn trước khi chuyển nơi ghi sang B. HOẶC chạy `ownbrain restore finalize --standalone` để chủ động mở khóa B theo bản file (chỉ xác nhận B khớp file, KHÔNG xác nhận khớp bản mới nhất của A).",
  restoreLockedSourceUnreachable:
    "Kho đích B khớp file xuất nhưng VẪN ĐANG KHÓA vì không liên hệ được nguồn A ({detail}). Hãy thử lại `ownbrain restore finalize --source-...` khi A truy cập được, chạy `ownbrain restore finalize --standalone` (chỉ xác nhận B khớp file, KHÔNG đối chiếu A), hoặc chạy `ownbrain restore abort --confirm` đúng kho đích B.",
  restoreLockedSourceRequired:
    "Kho đích B khớp file xuất nhưng VẪN ĐANG KHÓA vì phiên này yêu cầu đối chiếu nguồn A. Hãy truyền `--source-db`/`--source-url` cùng `ownbrain restore finalize`, truyền `--standalone` để chủ động mở khóa B chỉ xác nhận khớp file (không đối chiếu nguồn A), hoặc chạy `ownbrain restore abort --confirm` đúng kho đích B.",
  restoreFailed: "Phục hồi thất bại: {detail}",
};
