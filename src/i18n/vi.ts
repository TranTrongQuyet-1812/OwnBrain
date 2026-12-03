import type { Messages } from "./en.js";

export const vi: Messages = {
  cliUsage: [
    "Cách dùng: ownbrain <lệnh> [tùy chọn]",
    "",
    "Các lệnh:",
    "  token create   Tạo token thiết bị mới",
    "  token list     Liệt kê token thiết bị (không in token hay hash)",
    "  token revoke   Thu hồi token thiết bị theo ID",
    "",
    "Tùy chọn chung:",
    "  --db <đường dẫn>  Đường dẫn SQLite (mặc định: ~/.ownbrain/brain.db)",
    "  --lang <en|vi>    Đổi ngôn ngữ hiển thị (mặc định: OWNBRAIN_LANG hoặc ngôn ngữ máy)",
    "  -h, --help        Xem hướng dẫn",
  ].join("\n"),
  tokenUsage: [
    "Cách dùng:",
    "  ownbrain token create --name <tên> --scenes <s1,s2> --permissions <read|read_write|admin> [--expires <4h|7d|ISO>] [--db <đường dẫn>]",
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
};
