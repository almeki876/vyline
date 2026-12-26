# PORTING.md — tqmane/vyline からの移植記録と保守方針

このリポジトリ（almeki876/vyline）は **nezumi0627/vyline をベース**に、フォーク
**tqmane/vyline** の改良を取り込んだ統合ビルドです。今後の保守は nezumi 上流を
中心に行い、tqmane 由来の変更は本書で追跡できる状態を保ちます。

- 移植コミットはすべて `port(tqmane): ...` の接頭辞を持ち、可能な限り元の
  コミットハッシュを併記しています。
- プロトコル（`Vyline/packages/protocol` の submodule）だけは
  almeki876/vyline-api を向いています（下記「プロトコル側の移植」参照）。
  それ以外の submodule（plugin / themes / tools / search）は nezumi0627 のままです。

## 移植済み（アプリ側: almeki876/vyline, branch `merge/tqmane-ports`）

| コミット | 内容 | 元ネタ |
|---|---|---|
| fcae1e0 | 着信通話の応答経路を一貫移植（backend の incoming セッション生成・`POST /call/answer`・lineService.answerDirectCall、VERIFY タイムアウト時の再試行×3） | tqmane の着信応答実装一式 |
| 1913590 | 着信UI（TalkPollEvent の call 変種、store の incomingCall + 90秒stale掃除、callAnswer クライアント、useCall.answerCall、IncomingCallBanner） | 同上 |
| 294bb76 | グループ通話（allowlist、グループセッション取得/参加、joinOnly、参加者スナップショット） | cd29aef, b9bb131, e3640f1 |
| a53ff72 | 発信前確認ダイアログとマイク権限リクエストの表面化（権限拒否時のエラー表示を含む） | tqmane の通話UX |
| a79c132 | ビデオ通話一式（useCallVideo: VP8/WebCodecs・キーフレーム/ストール復帰、CallOverlay のビデオUI、backend のフレーム中継とキーフレームゲート） | 0a35adc, ecd1739, 0e18deb |
| a97e862 | 通話録画UI（useCallRecording、録画コントロール/ライブラリ/設定画面、設定セクション追加）とストア改良（recordingExtension、AAC/MP3 形式対応、保存先の書込可否チェック） | 618e7f7, 1e78779, 7a8fbd0 ほか |
| 5a94202 | E2EE送信の構造化エラー復旧（数値コード→名前変換、平文フォールバックの制限）と自鍵キャッシュ再同期（復号失敗時・鍵ローテーション時の invalidateSelfKeyCache、DM鍵クリアの60秒クールダウン） | eae2013, a8db89b |
| bcaec36 | リアクション参加者の表示（バッジの「詳細」から誰が・いつ押したかを表示） | 57bd677 |
| c7e7e0c | HTTP /mcp エンドポイント（Cloudflare Access JWT / APIトークン / ループバック認証、nezumi 既存の読み取り専用6ツールを公開） | 8b014b6, 406cd00 |
| d4f3fa7 | Android Docker 完全構築ガイド（docs/、イメージ参照は ghcr.io/almeki876/vyline に置換） | tqmane ドキュメント |

## 移植済み（プロトコル側: almeki876/vyline-api, branch `merge/tqmane-ports`）

| コミット | 内容 | 元ハッシュ |
|---|---|---|
| b9d8c62 | ビデオビットレート（SVC VP8） | 599fd9c |
| a0bf3fb | 暗号化メディア送信用の現行グループ鍵選択 | a28ef8f |
| 78e1783 | Evs3Assembler のシーケンス番号 | 600fccd |
| ff2493c | ミュート配送とレガシーメッセージングヘッダ | 8a9a2c5 |
| ae0beae | E2EEキーチェーン復号・送信者鍵登録 | bef22f9 |

## 移植しなかったもの（理由付き）

- **2026年9月の通話接続修正シリーズ（プロトコル）** — nezumi が 2026-09-12 に
  PR #15/#16 で取り込み済みで、その後さらに改良されている（例: 動画MACは
  公式仕様の mediaMac が tqmane の videoMediaHmac を置換）。二重移植はしない。
- **音声品質系（258fc68 / 52b181b / 3fc3b50）** — nezumi の EAS2 フレーミング、
  useCall のシームレス再生スケジューリング、メディアループ管理で上位互換。
- **グループ通話のプロトコルファイル** — nezumi と行単位で同一だったため不要。
- **未読保持（afef7a5）** — nezumi には localReadMarks の仕組みが無く未読モデルが
  異なる。既読無効（readDisabledMids）の条件分岐は nezumi 側に既にある。
- **モバイルコンポーザー等（7d7e6b3）** — tqmane の `src/ui/` CSS 構成前提で、
  nezumi のコンポーザー DOM 構造とは合わないため見送り。
- **デモモード** — nezumi の store / demoData / PrDemoPage に既に存在。
- **録画の容量予約・バックアップロック連携** — tqmane 側の
  mediaCapacityReservation / backupService のクォータ基盤が nezumi に無いため
  見送り（録画自体の上限チェックは nezumi 側の実装で担保）。
- **a8db89b の .bin ダウンロード修正・動画プレビュー/尺表示・mediaSendStaging** —
  送信ステージングは tqmane のファイル送信経路前提で nezumi の base64 送信経路に
  合わない。プレビュー系は受信側の別課題として未移植。
- **MCP の書き込みツール** — nezumi の MCP は読み取り専用が設計方針。HTTP 化に
  あたっても読み取り専用6ツールのままにした。
- **ActionDialog のネイティブコントローラ対応** — tqmane 専用の
  native-controller-surface（740行規模）が前提。ブラウザ表示では tqmane の
  非コントローラ経路と同一動作になるよう、showModal のみに簡略化した。

## フォーク独自の変更（上流・tqmane のどちらにも無いもの）

| 変更 | 内容 | 理由 |
|---|---|---|
| サブデバイス接続でアバター / スタンプ画像を表示 | LAN モードで CDN 画像（`/cdn/*`・`/api/cdn/*`）の GET に限り、Cookie（`vyline-subdevice-session` / `vyline-subdevice-installation-id`）のセッションでもサブデバイス認証を通すようにした（`backend/src/index.ts`）。フロントは localStorage のセッションを同一オリジン Cookie へ複写する（`apps/desktop/src/api/client.ts`）。検証は従来どおり `getSubdeviceSession` で、Cookie が開けるのは読み取り専用の CDN キャッシュプロキシのみ。他の API は従来どおりヘッダー必須 | アバター / スタンプは `<img>` で読み込まれ認証ヘッダーを付けられないため、サブデバイス接続では `/api/cdn/*` が 401 になり、画像が頭文字フォールバックになっていた。検討した代替案: (a) クエリにトークンを載せる案は、完全なセッショントークンが URL やログに残るため不採用。(c) `/api/cdn/*` の認証免除案は、未ペアリングの LAN 内端末にもプロキシを開くため不採用（プロキシ自体は LINE CDN の許可リスト内のみ取得可能でアカウントデータには届かないが、認証の原則を崩さない）。通話 WS のワンタイムチケットは単発接続用で、多数の画像読み込みには合わない。(b) Cookie ならトークンが URL に出ず、既存ペアリングも再ペアリングなしで効く |
| 遠隔ログイン画面はサブデバイス接続のみ表示 | `GET /healthz` の応答に `lanAccess` / `localRequest` を追加。ログイン画面はマウント時に /healthz を取得し、LAN モードかつ電話自身（127.0.0.1）以外からのアクセスの場合だけ、メール / QR / トークンのタブを出さず、サブデバイスタブを初期選択にする（取得失敗時は従来表示） | LAN モードでは主ログインがサーバー側で 403 "local request required" になり使えないのに、従来はタブが見えており、押して初めて失敗に気づく状態だった。サーバー側の拒否（強制）は不変で、表示だけを実態に合わせたもの |
| 依存パッケージのセキュリティ更新（ws / minimatch） | ルート `package.json` の overrides で ws を `^8.23.0`、minimatch を `^11.0.8` へ引き上げ（解決結果: ws 8.23.1 / minimatch 11.0.10）、`Vyline/cloudflare/package.json` の overrides に ws `^8.23.0` を追加し、両ロックファイルを更新 | Security Scan（OSV）が ws の GHSA-37g9-w4hg-h9qr と minimatch の GHSA-cf2h-pxjq-68xw 他2件（計5件）を検出したため。いずれも修正済みバージョンへの引き上げで解消 |
| リリースノート表示のオンオフ切替 | 設定に `showWhatsNewOnUpdate`（既定 ON）を追加。OFF のときはアップデート後の What's New 自動表示を行わず、設定「情報」内の What's New への導線も出さない。トグルは設定「更新」に配置し、新規 UI 文字列2件を source-strings.json と全11ロケールへ追加 | 更新のたびにリリースノートが自動表示されるのを止めたいという要望に応えるため。サーバー側の変更は無し |
| 入口ゲート連携のセルフペアリング | 入口 Worker が合言葉＋信頼端末を通ったブラウザへ署名付き短命証明 (Ed25519 JWT、5分) を付け、本体 (`backend/src/api/gateAssertion.ts`、`jose` で検証) は証明が正しい場合に限りそのブラウザ自身のサブデバイス接続登録 (`POST /api/auth/subdevices/self-pairing`) だけを許可する。公開鍵は既定で自フォーク入口用を埋め込み、`VYLINE_GATE_ASSERTION_PUBLIC_KEY` で差し替え・無効化 (`off`) 可能。秘密鍵は Worker secret のみ。ログイン画面に導線を追加 | サーバーが Galaxy A30 で、QR発行できる画面を日常的に開く人がいないため外出先で接続できなかった。上流想定の「Cloudflare Access＋サブデバイス二段階」の Access 証明検証と同型の連携を自前 Worker ゲートに足したもの。危険操作 (アカウント追加・削除、他端末管理、QR発行) は local-only のまま。弱める点: 「発行は電話自身のみ」から「ゲート＋信頼端末を通ったブラウザは自分の接続を発行できる」へ緩む。歯止めは信頼端末必須・短命証明・jti再利用防止・回数制限・監査ログ・削除/ブロックでの失効 |

## 上流 v1.2.4 取り込み（2026-12-24）

nezumi v1.2.4（830e3930、PR #415〜#532）を基本全部マージした。
競合53件は領域別に解消し、以下を保全した。

- tqmane由来の着信応答経路・着信UI（incomingCall + 90秒stale掃除は
  上流の store スライス分割後の `lib/store/polling.ts` 等へ再適用）、
  サブデバイス通話ワンタイムチケット、location.host 基準の通話WS、
  グループ/ビデオ/録画、通話記録セクション。
- フォーク独自: LANログイン分離、healthz の lanAccess/localRequest、
  CDN cookie認証、What's New表示切替、作者表示 almeki876、
  README末尾Thanks。
- プロトコルは almeki876/vyline-api へ上流 fa073a7 をマージ
  （競合なし。tqmane由来5コミットは全て保持され、上流に吸収されて
  いなかった）。
- 旧プラグイン（create-plugin）は上流方針どおり削除し、新プラグイン
  基盤（plugin-sdk）を採用した。Tailscale sidecar は v1.2.4 時点の
  上流実装をそのまま取り込んだ（上流mainでは後に削除されているため、
  次回追従時に再判定する）。
- MCP HTTP認証は上流方式（Bearerトークン＋readスコープ＋アカウント
  allowlist）へ寄せた。自フォーク旧方式（CF Access JWTのみ・loopback
  無トークン・VYLINE_MCP_* 環境変数）は廃止。
- あわせて、モバイル幅で更新画面が表示されなかった不具合と、
  チャットボタンで一覧へ戻らなかった不具合を修正した
  （chat-shell のペイン表示条件に updater を追加、回帰テスト付き）。

## 上流追従の手順

1. nezumi0627/vyline の main を取り込む（通常のマージ）。
2. 競合したら、まず nezumi 側の実装を正とする。本書の「移植済み」表と
   `port(tqmane):` コミットを参照し、移植分が上流に吸収されていないか確認する。
   - 上流に同等機能が入ったら移植分は捨てる（上流優先）。
   - 残す必要がある移植分だけを再適用する。
3. プロトコル submodule は almeki876/vyline-api の `merge/tqmane-ports` 系統を
   維持する。上流（nezumi0627/vyline-api）を取り込む際も上記5コミットを
   チェックし、吸収済みなら落とす。
4. マージ後は `bun run typecheck`（Vyline/ ルート）と関連テストを通してから PR。

## 既知の TODO

- ~~i18n: 移植で追加した静的UI文字列のカタログ取り込み~~ — 完了
  （2026-11-30、PR「i18n: 移植UI文字列をカタログへ取り込み、録画UIを uiText 化」。
  新規キー141件を source-strings.json と全11ロケールへ追加し、録画UI等の
  直書き文字列を `uiText(...)` 化した）。
- ~~stdio MCP（backend/src/mcp.ts）と HTTP MCP（backend/src/mcp/tools.ts）で
  ツール定義が二重化している。将来どちらかに寄せて一本化する。~~
  → 対応済み: tools.ts の `VYLINE_TOOL_DEFINITIONS`（zod スキーマ付き）を正本とし、
  stdio は登録のみ、HTTP は JSON スキーマを導出して共用する形に一本化した。

## tqmane PR #96 取り込み（2026-12-25）

tqmane/vyline PR #96（大容量・高画質・長尺動画のメディア送信）を、分割後の
現行構造（`lib/store/send.ts`、`service/lineService/send.ts` 等）に合わせて
移植した。以前「移植しなかったもの」に挙げた mediaSendStaging は、今回
base64 一括送信そのものを置き換える形で取り込んだ。

- **11MB 上限撤廃**: フロントの 11MB チェック（store / message-input）を除去。
  バックエンドは `service/mediaSendStaging.ts` を新設し、リクエストボディを
  一時ファイルへストリーミングする（start → item PUT → preview PUT →
  complete）。人工的な上限は無く、実効上限はディスク空き容量
  （下限 512MiB を残す、`VYLINE_MEDIA_SEND_FREE_SPACE_FLOOR_BYTES` で変更可）と
  任意上限 `VYLINE_MEDIA_SEND_MAX_BYTES`（未設定 = 無制限）。プレビュー上限
  4MiB、バッチ最大64件。旧 base64 JSON 経路（send-media / send-media-batch）は
  互換用に残し、上限は任意設定のみ、デコード後はステージングファイル経由で送る。
- **タイムアウト緩和**: 既定10分（`VYLINE_MEDIA_SEND_TIMEOUT_MS`）、
  アイテム数・総バイト数（256KiB/s 想定）に連動して最大2時間。
  complete は NDJSON heartbeat で返し、Bun idleTimeout で待ちが切れない。
  タイムアウト時は AbortSignal で実送信も止め、ステージングファイルは
  送信 settle 後に削除する。
- **高画質送信既定ON**: `highQualityImages` 既定 true（初期設定・デモ）。
  送信パネルに「高画質で送信」チェックを追加（初期値は設定に従う）。
  圧縮時の品質も長辺4096px・JPEG 0.92 へ引き上げ。
- **5分超動画**: `utils/videoMetadata.ts` を新設し、尺（durationMs）と
  プレビュー画像を取得して送る（高画質時はプレビュー長辺1280px・0.92）。
  E2EE は `uploadMediaByE2EEFromFile`（durationMs / previewPath 対応）を使用。
- **平文フォールバックのゲート維持**: 暗号化失敗時の平文送信は
  `canRetryPlainSend` を通る場合のみ（無条件平文送信はしない）。
  通話まわり（着信応答・サブデバイス通話チケット）は変更していない。
- プロトコル側（duration クランプ 299,999ms・E2EE 上限撤廃）と submodule
  更新は almeki876/vyline-api 側で別途行う。

## 複数アカウント切替・UI設定同期（第2・第3段階、2026-12-26）

- **複数アカウント**: サブデバイスを `accountIds: string[]` 化し、1セッションで
  ログイン中アカウントを切り替えられるようにした。旧形式 `accountId` 単数は
  読み込み時に移行する（再ペアリング不要）。セルフペアリングはログイン中
  全アカウントを許可し、QRペアリングは1件選択も複数指定もできる。
  再ペアリングでは発行時の集合へ置き換え、旧集合との和集合にはしない
  （許可が意図せず広がらない）。認可スコープ（line / push / agent-i /
  settings・handoff・diagnostics の MID）・アカウント一覧・通話WSは
  すべて集合判定で、許可外は403。管理操作（QR発行・一覧・削除・ブロック）は
  従来どおり local-only。弱める点: 1セッション窃取時の到達範囲が
  許可アカウント分へ広がる。インストールID束縛と削除/ブロック失効は維持。
- **UI設定同期**: テーマと言語・表示設定のサブセットだけをアカウント設定API
  （MID単位）の `ui` フィールドへ保存し、別ブラウザでも揃うようにした。
  競合は最終更新時刻の新しい方を採用し、古い更新では上書きしない。
  端末固有の設定（サイドバー幅・下書き・プロキシ・ベータ機能等）は同期しない。
  上流はブラウザ保存前提のため、フォーク独自機能として保全対象にする。
