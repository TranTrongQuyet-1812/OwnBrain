import type { Messages } from "./en.js";

export const vi: Messages = {
  cliUsage: [
    "Cách dùng: ownbrain <lệnh> [tùy chọn]",
    "",
    "Các lệnh:",
    "  start          Chạy MCP Streamable HTTP server (mặc định: 127.0.0.1:3777)",
    "  stdio          Chạy MCP server qua stdio (chế độ admin cục bộ)",
    "  backup         Sao lưu SQLite an toàn khi đang chạy WAL và xoay vòng bản cũ",
    "  init-client    Sinh cấu hình MCP cho Antigravity, Claude Code hoặc Cursor",
    "  migrate-tencent Chuyển dữ liệu từ Tencent Memory vectors.db sang OwnBrain",
    "  token create   Tạo token thiết bị mới",
    "  token list     Liệt kê token thiết bị (không in token hay hash)",
    "  token revoke   Thu hồi token thiết bị theo ID",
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
  ].join("\n"),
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
};
