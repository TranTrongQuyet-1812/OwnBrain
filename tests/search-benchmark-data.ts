import type { MemoryType } from "../src/core/index.js";

export type BenchmarkGroup =
  | "accented"
  | "unaccented"
  | "d_stroke"
  | "synonyms"
  | "paraphrase"
  | "cross_lingual"
  | "or_noise_and_scene"
  | "vi_stopword_homographs"
  | "high_cardinality_scene";

export interface BenchmarkMemory {
  id: string;
  content: string;
  type: MemoryType;
  scene: string;
  priority: number;
}

export interface BenchmarkQuestion {
  id: string;
  group: BenchmarkGroup;
  query: string;
  /** Pre-written simulated AI retry query when first recall misses (used only in retry simulation). */
  retryQuery?: string;
  currentScene?: string;
  expectedIds: string[];
}

/**
 * Locked synthetic corpus (46 memories across 6 scenes) for P1-12 Tier-1 keyword search benchmark.
 * Contains realistic Vietnamese, English, mixed tech terms, and stopword-rich distractors.
 * Never contains real personal memories or real secrets.
 */
export const BENCHMARK_MEMORIES: readonly BenchmarkMemory[] = [
  // --- OwnBrain scene ---
  {
    id: "m01",
    content: "Quyết định dùng node:sqlite tích hợp sẵn trên Node 22.16 trở lên thay cho better-sqlite3",
    type: "decision",
    scene: "OwnBrain",
    priority: 95,
  },
  {
    id: "m02",
    content: "Đường dẫn lưu cơ sở dữ liệu mặc định nằm tại thư mục ~/.ownbrain/brain.db với quyền 0600",
    type: "fact",
    scene: "OwnBrain",
    priority: 90,
  },
  {
    id: "m03",
    content: "Chống trùng lặp bằng hàm băm SHA-256 trên nội dung có dấu viết thường trong cùng scene",
    type: "decision",
    scene: "OwnBrain",
    priority: 90,
  },
  {
    id: "m04",
    content: "Token thiết bị không phải admin bắt buộc phải có hạn sử dụng expires_at và không truyền qua URL",
    type: "decision",
    scene: "OwnBrain",
    priority: 95,
  },
  {
    id: "m05",
    content: "Giao thức MCP Streamable HTTP chạy chế độ stateless tại POST /mcp dùng Hono và WebStandard transport",
    type: "project",
    scene: "OwnBrain",
    priority: 90,
  },
  {
    id: "m06",
    content: "Secret Guard chạy phía server để chặn khóa API, mật khẩu và chuỗi kết nối trước khi ghi vào SQLite",
    type: "fact",
    scene: "OwnBrain",
    priority: 95,
  },
  {
    id: "m07",
    content: "Chỉ số đánh giá tìm kiếm nấc 1 yêu cầu tỷ lệ đúng top 5 đạt ít nhất 85 phần trăm",
    type: "decision",
    scene: "OwnBrain",
    priority: 85,
  },
  {
    id: "m08",
    content: "Server OwnBrain lắng nghe mặc định trên địa chỉ 127.0.0.1 cổng 3777 và bật cảnh báo khi OWNBRAIN_PUBLIC=true",
    type: "fact",
    scene: "OwnBrain",
    priority: 85,
  },

  // --- Work scene ---
  {
    id: "m09",
    content: "Họp đứng đầu ngày của nhóm backend diễn ra lúc 9 giờ sáng thứ Hai đến thứ Sáu",
    type: "fact",
    scene: "Work",
    priority: 80,
  },
  {
    id: "m10",
    content: "Quy trình triển khai staging yêu cầu chạy vitest và kiểm tra kiểu TypeScript trước khi tạo pull request",
    type: "decision",
    scene: "Work",
    priority: 85,
  },
  {
    id: "m11",
    content: "Dịch vụ thanh toán dùng hàng đợi Redis Streams để xử lý hóa đơn bất đồng bộ và thử lại tối đa 3 lần",
    type: "project",
    scene: "Work",
    priority: 90,
  },
  {
    id: "m12",
    content: "Định dạng nhật ký ứng dụng sản xuất tuân theo JSON có trường trace_id và không in dữ liệu nhạy cảm",
    type: "decision",
    scene: "Work",
    priority: 85,
  },
  {
    id: "m13",
    content: "Backup job runs nightly at 02:00 UTC using SQLite online backup API and retains 14 snapshots",
    type: "fact",
    scene: "Work",
    priority: 85,
  },
  {
    id: "m14",
    content: "Payment gateway webhook signature verification uses HMAC-SHA256 with constant-time comparison",
    type: "decision",
    scene: "Work",
    priority: 90,
  },
  {
    id: "m15",
    content: "Frontend dashboard connects to GraphQL endpoint and caches user profile queries for 5 minutes",
    type: "project",
    scene: "Work",
    priority: 80,
  },
  {
    id: "m16",
    content: "Máy chủ dựng CI dùng Node 24 LTS trong container Alpine chạy bằng tài khoản không có quyền root",
    type: "fact",
    scene: "Work",
    priority: 85,
  },
  {
    id: "m17",
    content: "Đóng gói Docker cho dịch vụ tìm kiếm dùng multi-stage build để giảm dung lượng image xuống dưới 120MB",
    type: "project",
    scene: "Work",
    priority: 80,
  },

  // --- School scene ---
  {
    id: "m18",
    content: "Đồ án tốt nghiệp nghiên cứu tối ưu truy vấn toàn văn tiếng Việt trên hệ nhúng tài nguyên thấp",
    type: "project",
    scene: "School",
    priority: 95,
  },
  {
    id: "m19",
    content: "Giảng viên hướng dẫn yêu cầu nộp báo cáo tiến độ chương 3 vào tối thứ Sáu hàng tuần",
    type: "fact",
    scene: "School",
    priority: 90,
  },
  {
    id: "m20",
    content: "Phòng thực hành mạng máy tính ở tầng 4 dùng máy trạm chung nên chỉ cấp token đọc ghi ngắn hạn 4 giờ",
    type: "decision",
    scene: "School",
    priority: 90,
  },
  {
    id: "m21",
    content: "Môn hệ điều hành dùng Ubuntu Linux để biên dịch nhân và thực hành đồng bộ luồng bằng mutex",
    type: "fact",
    scene: "School",
    priority: 80,
  },
  {
    id: "m22",
    content: "Bài tập lớn môn an toàn thông tin phân tích lỗ hổng BOLA và kiểm soát phân quyền theo đối tượng",
    type: "project",
    scene: "School",
    priority: 85,
  },
  {
    id: "m23",
    content: "Thư viện trường mở cửa từ 7 giờ 30 sáng đến 21 giờ tối kể cả ngày thứ Bảy",
    type: "fact",
    scene: "School",
    priority: 75,
  },
  {
    id: "m24",
    content: "Thuật toán nén dữ liệu Huffman được cài đặt bằng C++17 không dùng thư viện ngoài",
    type: "project",
    scene: "School",
    priority: 80,
  },

  // --- DevOps scene ---
  {
    id: "m25",
    content: "Mạng riêng Tailscale kết nối máy ở nhà với VPS không cần mở cổng công khai trên tường lửa",
    type: "decision",
    scene: "DevOps",
    priority: 95,
  },
  {
    id: "m26",
    content: "Cloudflare Tunnel định tuyến HTTPS cổng 443 về container nội bộ và tự động cấp chứng chỉ TLS",
    type: "fact",
    scene: "DevOps",
    priority: 90,
  },
  {
    id: "m27",
    content: "Cảnh báo dung lượng ổ đĩa gửi về Telegram khi phân vùng dữ liệu vượt ngưỡng 80 phần trăm",
    type: "fact",
    scene: "DevOps",
    priority: 85,
  },
  {
    id: "m28",
    content: "Prometheus scrapes metrics every 15 seconds and Grafana displays p95 latency panels",
    type: "project",
    scene: "DevOps",
    priority: 85,
  },
  {
    id: "m29",
    content: "Firewall rules allow only SSH on Tailscale interface and drop all public inbound traffic",
    type: "decision",
    scene: "DevOps",
    priority: 90,
  },
  {
    id: "m30",
    content: "Reverse proxy Nginx enables HTTP/2, strict transport security header, and 2MB request size cap",
    type: "fact",
    scene: "DevOps",
    priority: 85,
  },
  {
    id: "m31",
    content: "Định kỳ xoay vòng chứng chỉ SSH và rà soát danh sách khóa công khai mỗi quý một lần",
    type: "decision",
    scene: "DevOps",
    priority: 85,
  },

  // --- Personal scene ---
  {
    id: "m32",
    content: "Thói quen chạy bộ buổi sáng 5 km quanh công viên vào các ngày thứ Ba, thứ Năm và Chủ Nhật",
    type: "fact",
    scene: "Personal",
    priority: 75,
  },
  {
    id: "m33",
    content: "Ưa thích bàn phím cơ bố cục 75 phần trăm dùng switch tactile gõ êm khi làm việc ban đêm",
    type: "persona",
    scene: "Personal",
    priority: 80,
  },
  {
    id: "m34",
    content: "Đọc sách về kiến trúc phần mềm mỗi tối trước khi ngủ khoảng 30 phút để ghi chép ý tưởng",
    type: "persona",
    scene: "Personal",
    priority: 80,
  },
  {
    id: "m35",
    content: "Kế hoạch du lịch Đà Lạt vào tháng 12 gồm tham quan đồi chè Cầu Đất và uống cà phê rang xay",
    type: "fact",
    scene: "Personal",
    priority: 75,
  },
  {
    id: "m36",
    content: "Đặt lịch khám răng định kỳ 6 tháng một lần tại nha khoa gần nhà",
    type: "fact",
    scene: "Personal",
    priority: 70,
  },
  {
    id: "m37",
    content: "Thích pha cà phê pour-over hạt Arabica rang vừa với tỷ lệ 1:15 ở nhiệt độ nước 92 độ C",
    type: "persona",
    scene: "Personal",
    priority: 80,
  },

  // --- General scene ---
  {
    id: "m38",
    content: "Luôn trả lời ngắn gọn bằng tiếng Việt có dấu, giải thích vì sao trước khi sửa mã nguồn",
    type: "persona",
    scene: "General",
    priority: 95,
  },
  {
    id: "m39",
    content: "Không bao giờ tự ý chạy git push hoặc viết lại lịch sử commit khi chưa có xác nhận rõ ràng",
    type: "persona",
    scene: "General",
    priority: 95,
  },
  {
    id: "m40",
    content: "Prefers dark theme editor with JetBrains Mono font size 14 and 2-space indentation",
    type: "persona",
    scene: "General",
    priority: 85,
  },
  {
    id: "m41",
    content: "Đường truyền cáp quang ở nhà có địa chỉ IP nội bộ router là 192.168.1.1 và bật IPv6",
    type: "fact",
    scene: "General",
    priority: 75,
  },
  {
    id: "m42",
    content: "Ghi chú có chứa ký tự Ðồng bộ và từ mềm nối\u00ADnhau cùng khoảng\u200Btrắng ẩn để kiểm thử chuẩn hóa",
    type: "fact",
    scene: "General",
    priority: 80,
  },

  // --- Stopword-rich distractors in Work scene (stress OR stopword & scene-tier noise) ---
  {
    id: "m43",
    content: "Ghi chú của dự án cho nhóm về cách làm việc trong tuần này là cập nhật bảng công việc",
    type: "fact",
    scene: "Work",
    priority: 85,
  },
  {
    id: "m44",
    content: "Tài liệu hướng dẫn của đội ngũ cho người mới vào làm trong tháng đầu tiên với các bước cơ bản",
    type: "fact",
    scene: "Work",
    priority: 85,
  },
  {
    id: "m45",
    content: "Danh sách việc cần làm của nhóm trong ngày hôm nay cho các tính năng nhỏ và sửa lỗi giao diện",
    type: "fact",
    scene: "Work",
    priority: 85,
  },
  {
    id: "m46",
    content: "Notes for the team on how to review pull requests with a checklist in the repository",
    type: "fact",
    scene: "Work",
    priority: 85,
  },
];

/**
 * 60 locked benchmark questions across 7 groups.
 * DO NOT modify questions or expectedIds after measuring baseline!
 */
export const BENCHMARK_QUESTIONS: readonly BenchmarkQuestion[] = [
  // === 1. Accented Vietnamese (10) ===
  {
    id: "q01",
    group: "accented",
    query: "chống trùng lặp SHA-256",
    expectedIds: ["m03"],
  },
  {
    id: "q02",
    group: "accented",
    query: "họp đứng đầu ngày backend",
    expectedIds: ["m09"],
  },
  {
    id: "q03",
    group: "accented",
    query: "hàng đợi Redis Streams hóa đơn",
    expectedIds: ["m11"],
  },
  {
    id: "q04",
    group: "accented",
    query: "báo cáo tiến độ chương 3",
    expectedIds: ["m19"],
  },
  {
    id: "q05",
    group: "accented",
    query: "lỗ hổng BOLA phân quyền",
    expectedIds: ["m22"],
  },
  {
    id: "q06",
    group: "accented",
    query: "cảnh báo dung lượng ổ đĩa Telegram",
    expectedIds: ["m27"],
  },
  {
    id: "q07",
    group: "accented",
    query: "chạy bộ buổi sáng công viên",
    expectedIds: ["m32"],
  },
  {
    id: "q08",
    group: "accented",
    query: "bàn phím cơ switch tactile",
    expectedIds: ["m33"],
  },
  {
    id: "q09",
    group: "accented",
    query: "cà phê pour-over Arabica",
    expectedIds: ["m37"],
  },
  {
    id: "q10",
    group: "accented",
    query: "thuật toán nén dữ liệu Huffman",
    expectedIds: ["m24"],
  },

  // === 2. Unaccented Vietnamese (10) ===
  {
    id: "q11",
    group: "unaccented",
    query: "chong trung lap ham bam",
    expectedIds: ["m03"],
  },
  {
    id: "q12",
    group: "unaccented",
    query: "token thiet bi han su dung",
    expectedIds: ["m04"],
  },
  {
    id: "q13",
    group: "unaccented",
    query: "quy trinh trien khai staging vitest",
    expectedIds: ["m10"],
  },
  {
    id: "q14",
    group: "unaccented",
    query: "thu vien truong mo cua",
    expectedIds: ["m23"],
  },
  {
    id: "q15",
    group: "unaccented",
    query: "mang rieng tailscale tuong lua",
    expectedIds: ["m25"],
  },
  {
    id: "q16",
    group: "unaccented",
    query: "chung chi TLS cloudflare tunnel",
    expectedIds: ["m26"],
  },
  {
    id: "q17",
    group: "unaccented",
    query: "kham rang nha khoa",
    expectedIds: ["m36"],
  },
  {
    id: "q18",
    group: "unaccented",
    query: "tra loi ngan gon tieng viet",
    expectedIds: ["m38"],
  },
  {
    id: "q19",
    group: "unaccented",
    query: "khong tu y git push",
    expectedIds: ["m39"],
  },
  {
    id: "q20",
    group: "unaccented",
    query: "he dieu hanh ubuntu mutex",
    expectedIds: ["m21"],
  },

  // === 3. Vietnamese đ/Đ + Eth Ð/ð + invisible characters (8) ===
  {
    id: "q21",
    group: "d_stroke",
    query: "duong dan luu co so du lieu",
    expectedIds: ["m02"],
  },
  {
    id: "q22",
    group: "d_stroke",
    query: "đường dẫn ~/.ownbrain",
    expectedIds: ["m02"],
  },
  {
    id: "q23",
    group: "d_stroke",
    query: "do an tot nghiep truy van toan van",
    expectedIds: ["m18"],
  },
  {
    id: "q24",
    group: "d_stroke",
    query: "dong goi docker multi-stage",
    expectedIds: ["m17"],
  },
  {
    id: "q25",
    group: "d_stroke",
    query: "du lich da lat doi che cau dat",
    expectedIds: ["m35"],
  },
  {
    id: "q26",
    group: "d_stroke",
    query: "duong truyen cap quang router",
    expectedIds: ["m41"],
  },
  {
    id: "q27",
    group: "d_stroke",
    query: "dinh ky xoay vong chung chi SSH",
    expectedIds: ["m31"],
  },
  {
    id: "q28",
    group: "d_stroke",
    query: "dong bo noinhau khoangtrang",
    expectedIds: ["m42"],
  },

  // === 4. Synonyms (8) — includes simulated AI retryQuery ===
  {
    id: "q29",
    group: "synonyms",
    query: "bộ lọc bí mật chặn api key",
    retryQuery: "Secret Guard khóa API mật khẩu",
    expectedIds: ["m06"],
  },
  {
    id: "q30",
    group: "synonyms",
    query: "daily standup sáng thứ hai",
    retryQuery: "họp đứng đầu ngày 9 giờ sáng",
    expectedIds: ["m09"],
  },
  {
    id: "q31",
    group: "synonyms",
    query: "khóa tạm phòng lab 4 tiếng",
    retryQuery: "phòng thực hành token ngắn hạn 4 giờ",
    expectedIds: ["m20"],
  },
  {
    id: "q32",
    group: "synonyms",
    query: "sao lưu tự động ban đêm",
    retryQuery: "backup nightly 02:00 UTC snapshots",
    expectedIds: ["m13"],
  },
  {
    id: "q33",
    group: "synonyms",
    query: "chữ ký webhook thanh toán",
    retryQuery: "payment gateway webhook HMAC-SHA256",
    expectedIds: ["m14"],
  },
  {
    id: "q34",
    group: "synonyms",
    query: "bật VPN riêng tới máy chủ",
    retryQuery: "Tailscale VPS tường lửa",
    expectedIds: ["m25"],
  },
  {
    id: "q35",
    group: "synonyms",
    query: "đọc sách buổi tối 30 phút",
    retryQuery: "đọc sách kiến trúc phần mềm trước khi ngủ",
    expectedIds: ["m34"],
  },
  {
    id: "q36",
    group: "synonyms",
    query: "địa chỉ cổng chạy server local",
    retryQuery: "127.0.0.1 cổng 3777 OWNBRAIN_PUBLIC",
    expectedIds: ["m08"],
  },

  // === 5. Paraphrase (8) — includes simulated AI retryQuery ===
  {
    id: "q37",
    group: "paraphrase",
    query: "tại sao không cài better-sqlite3",
    retryQuery: "node:sqlite Node 22.16 better-sqlite3",
    expectedIds: ["m01"],
  },
  {
    id: "q38",
    group: "paraphrase",
    query: "ngưỡng đạt chất lượng tìm kiếm là bao nhiêu",
    retryQuery: "đánh giá tìm kiếm nấc 1 top 5 85 phần trăm",
    expectedIds: ["m07"],
  },
  {
    id: "q39",
    group: "paraphrase",
    query: "format log production có quy định gì",
    retryQuery: "định dạng nhật ký JSON trace_id nhạy cảm",
    expectedIds: ["m12"],
  },
  {
    id: "q40",
    group: "paraphrase",
    query: "container CI chạy quyền gì trên Alpine",
    retryQuery: "CI Node 24 Alpine không có quyền root",
    expectedIds: ["m16"],
  },
  {
    id: "q41",
    group: "paraphrase",
    query: "đi chơi cao nguyên tháng 12 uống gì",
    retryQuery: "Đà Lạt tháng 12 đồi chè cà phê",
    expectedIds: ["m35"],
  },
  {
    id: "q42",
    group: "paraphrase",
    query: "giao diện code thích font nào và thụt lề mấy cách",
    retryQuery: "dark theme JetBrains Mono 14 2-space",
    expectedIds: ["m40"],
  },
  {
    id: "q43",
    group: "paraphrase",
    query: "làm sao giữ kích thước Docker image nhỏ",
    retryQuery: "Docker multi-stage build 120MB",
    expectedIds: ["m17"],
  },
  {
    id: "q44",
    group: "paraphrase",
    query: "bao lâu thay khóa SSH một lần",
    retryQuery: "xoay vòng chứng chỉ SSH mỗi quý",
    expectedIds: ["m31"],
  },

  // === 6. Cross-lingual (Vietnamese <-> English) (8) — includes simulated AI retryQuery ===
  {
    id: "q45",
    group: "cross_lingual",
    query: "lịch sao lưu SQLite và giữ mấy bản",
    retryQuery: "backup nightly SQLite 14 snapshots",
    expectedIds: ["m13"],
  },
  {
    id: "q46",
    group: "cross_lingual",
    query: "xác thực chữ ký webhook cổng thanh toán",
    retryQuery: "payment webhook signature HMAC-SHA256",
    expectedIds: ["m14"],
  },
  {
    id: "q47",
    group: "cross_lingual",
    query: "giao diện web cache GraphQL bao lâu",
    retryQuery: "frontend dashboard GraphQL caches 5 minutes",
    expectedIds: ["m15"],
  },
  {
    id: "q48",
    group: "cross_lingual",
    query: "giám sát độ trễ p95 bằng biểu đồ",
    retryQuery: "Prometheus Grafana p95 latency metrics",
    expectedIds: ["m28"],
  },
  {
    id: "q49",
    group: "cross_lingual",
    query: "quy tắc tường lửa chỉ cho phép SSH qua Tailscale",
    retryQuery: "firewall SSH Tailscale drop public inbound",
    expectedIds: ["m29"],
  },
  {
    id: "q50",
    group: "cross_lingual",
    query: "cấu hình Nginx giới hạn kích thước request",
    retryQuery: "Nginx HTTP/2 2MB request size cap",
    expectedIds: ["m30"],
  },
  {
    id: "q51",
    group: "cross_lingual",
    query: "editor dark mode font preference",
    retryQuery: "dark theme JetBrains Mono font",
    expectedIds: ["m40"],
  },
  {
    id: "q52",
    group: "cross_lingual",
    query: "stateless HTTP endpoint for MCP",
    retryQuery: "MCP Streamable HTTP stateless POST /mcp Hono",
    expectedIds: ["m05"],
  },

  // === 7. OR noise (stopwords + weak current_scene vs strong other-scene) (8) ===
  {
    id: "q53",
    group: "or_noise_and_scene",
    query: "quyết định của dự án về cách chống trùng lặp là gì",
    currentScene: "Work",
    expectedIds: ["m03"],
  },
  {
    id: "q54",
    group: "or_noise_and_scene",
    query: "cách cấu hình của hệ thống cho việc bảo vệ bí mật trên server là gì",
    currentScene: "Work",
    expectedIds: ["m06"],
  },
  {
    id: "q55",
    group: "or_noise_and_scene",
    query: "thông tin của thư viện ở trường mở cửa vào giờ nào trong ngày",
    currentScene: "Work",
    expectedIds: ["m23"],
  },
  {
    id: "q56",
    group: "or_noise_and_scene",
    query: "cho tôi xem cảnh báo về dung lượng của ổ đĩa trên Telegram",
    currentScene: "Work",
    expectedIds: ["m27"],
  },
  {
    id: "q57",
    group: "or_noise_and_scene",
    query: "what is the configuration for Prometheus and Grafana latency in the cluster",
    currentScene: "Work",
    expectedIds: ["m28"],
  },
  {
    id: "q58",
    group: "or_noise_and_scene",
    query: "how to check the firewall rules for SSH with Tailscale in the server",
    currentScene: "Work",
    expectedIds: ["m29"],
  },
  {
    id: "q59",
    group: "or_noise_and_scene",
    query: "lịch chạy bộ vào buổi sáng của tôi ở quanh công viên là những ngày nào",
    currentScene: "Work",
    expectedIds: ["m32"],
  },
  {
    id: "q60",
    group: "or_noise_and_scene",
    query: "tỷ lệ và nhiệt độ của nước để pha cà phê Arabica là bao nhiêu",
    currentScene: "Work",
    expectedIds: ["m37"],
  },
];

/**
 * Group 8 (added after P1-12 review without altering the original 60 questions):
 * Vietnamese terms whose unaccented forms collide with stopwords (`thi`, `sao`,
 * `an`, `o`, `de`, `va`, `the`, `den`), surrounded by distractors sharing the
 * non-colliding companion word so dropping the first word pushes targets out of top 5.
 */
export const HOMOGRAPH_BENCHMARK_MEMORIES: readonly BenchmarkMemory[] = [
  { id: "h01", content: "Lịch thi cuối kỳ môn mạng máy tính diễn ra sáng thứ Tư", type: "fact", scene: "School", priority: 85 },
  { id: "h02", content: "Quy trình sao lưu cơ sở dữ liệu hàng đêm bằng VACUUM INTO", type: "decision", scene: "OwnBrain", priority: 85 },
  { id: "h03", content: "Kiểm tra an toàn thông tin trước khi phát hành bản mới", type: "decision", scene: "OwnBrain", priority: 85 },
  { id: "h04", content: "Ổ cứng SSD dự phòng gắn ngoài dung lượng 2TB định dạng ext4", type: "fact", scene: "Personal", priority: 85 },
  { id: "h05", content: "Đề cương ôn tập môn thuật toán gồm cây cân bằng và quy hoạch động", type: "fact", scene: "School", priority: 85 },
  { id: "h06", content: "Vá lỗi bảo mật trên reverse proxy trước khi mở kết nối từ xa", type: "decision", scene: "DevOps", priority: 85 },
  { id: "h07", content: "Thẻ nhớ microSD 256GB dùng cho máy ảnh du lịch cuối tuần", type: "fact", scene: "Personal", priority: 85 },
  { id: "h08", content: "Đèn bàn học chống cận dùng nhiệt độ màu 4000K ấm dịu mắt", type: "fact", scene: "Personal", priority: 85 },
  // Distractors with higher priority sharing the companion words (`lịch`, `lưu`, `toàn`, `cứng`, `cương`, `lỗi`, `nhớ`, `bàn`)
  ...Array.from({ length: 6 }, (_, i) => ({
    id: `hd_lich_${i}`,
    content: `Lịch họp nhóm dự án số ${i + 1} vào chiều thứ Năm`,
    type: "fact" as const,
    scene: "Work",
    priority: 95,
  })),
  ...Array.from({ length: 6 }, (_, i) => ({
    id: `hd_luu_${i}`,
    content: `Lưu nháp tài liệu thiết kế giao diện phần ${i + 1}`,
    type: "fact" as const,
    scene: "Work",
    priority: 95,
  })),
  ...Array.from({ length: 6 }, (_, i) => ({
    id: `hd_toan_${i}`,
    content: `Báo cáo toàn bộ tiến độ sản phẩm quý ${i + 1}`,
    type: "fact" as const,
    scene: "Work",
    priority: 95,
  })),
  ...Array.from({ length: 6 }, (_, i) => ({
    id: `hd_cung_${i}`,
    content: `Vỏ cứng bảo vệ thiết bị đo lường mẫu ${i + 1}`,
    type: "fact" as const,
    scene: "Work",
    priority: 95,
  })),
  ...Array.from({ length: 6 }, (_, i) => ({
    id: `hd_loi_${i}`,
    content: `Danh sách lỗi giao diện trình duyệt bản ${i + 1}`,
    type: "fact" as const,
    scene: "Work",
    priority: 95,
  })),
  ...Array.from({ length: 6 }, (_, i) => ({
    id: `hd_nho_${i}`,
    content: `Ghi nhớ kiểm tra hóa đơn điện nước tháng ${i + 1}`,
    type: "fact" as const,
    scene: "Work",
    priority: 95,
  })),
  ...Array.from({ length: 6 }, (_, i) => ({
    id: `hd_ban_${i}`,
    content: `Bàn làm việc gỗ sồi kích thước mẫu ${i + 1}`,
    type: "fact" as const,
    scene: "Work",
    priority: 95,
  })),
];

export const HOMOGRAPH_BENCHMARK_QUESTIONS: readonly BenchmarkQuestion[] = [
  { id: "q61", group: "vi_stopword_homographs", query: "lịch thi", expectedIds: ["h01"] },
  { id: "q62", group: "vi_stopword_homographs", query: "lich thi", expectedIds: ["h01"] },
  { id: "q63", group: "vi_stopword_homographs", query: "sao lưu", expectedIds: ["h02"] },
  { id: "q64", group: "vi_stopword_homographs", query: "sao luu", expectedIds: ["h02"] },
  { id: "q65", group: "vi_stopword_homographs", query: "an toàn", expectedIds: ["h03"] },
  { id: "q66", group: "vi_stopword_homographs", query: "ổ cứng", expectedIds: ["h04"] },
  { id: "q67", group: "vi_stopword_homographs", query: "vá lỗi", expectedIds: ["h06"] },
  { id: "q68", group: "vi_stopword_homographs", query: "thẻ nhớ", expectedIds: ["h07"] },
  { id: "q69", group: "vi_stopword_homographs", query: "the nho", expectedIds: ["h07"] },
  { id: "q70", group: "vi_stopword_homographs", query: "đèn bàn", expectedIds: ["h08"] },
];

/**
 * Group 9 (added after P1-12 review):
 * More than 60 matching records in another scene (exceeding the 50-row candidate cap)
 * with higher priority than a strong matching record in `current_scene`.
 */
export const HIGH_CARDINALITY_BENCHMARK_MEMORIES: readonly BenchmarkMemory[] = [
  ...Array.from({ length: 65 }, (_, i) => ({
    id: `hc_other_${i + 1}`,
    content: `deploy server replica node ${i + 1} with automated health check`,
    type: "fact" as const,
    scene: "Other",
    priority: 98,
  })),
  {
    id: "hc_current_1",
    content: "deploy server production checklist for OwnBrain release",
    type: "decision",
    scene: "OwnBrain",
    priority: 75,
  },
  {
    id: "hc_general_1",
    content: "deploy server general fallback runbook",
    type: "fact",
    scene: "General",
    priority: 75,
  },
];

export const HIGH_CARDINALITY_BENCHMARK_QUESTIONS: readonly BenchmarkQuestion[] = [
  {
    id: "q71",
    group: "high_cardinality_scene",
    query: "deploy server",
    currentScene: "OwnBrain",
    expectedIds: ["hc_current_1"],
  },
  {
    id: "q72",
    group: "high_cardinality_scene",
    query: "deploy server",
    currentScene: "Work",
    expectedIds: ["hc_general_1"],
  },
];

