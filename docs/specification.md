# spec-integrator 仕様書 (Specification Document)

`spec-integrator` は、仕様駆動開発（Specification-Driven Development）を採用するソフトウェア・システム開発プロジェクトにおいて、ドキュメントの構造、要求トレーサビリティ、Tier 階層依存、形式検証モデル（pyModelChecking）、およびセマンティック整合性（LLM as a Judge）を CI 上で厳格に検証・可視化するための汎用 Python CLI ツールです。

---

## 1. 背景と設計思想

大規模・高信頼システム（組み込み OS、ハイパーバイザ、分散システム等）では、ドキュメントが単なる説明資料ではなく**「コードと形式検証モデルに先行する設計正本（Single Source of Truth）」**となります。

`spec-integrator` は以下の原則に基づいて設計されています：
1. **設定駆動型（Configuration-Driven）**: プロジェクト独自のドキュメント階層（Tier 構造）やキーワードルールを設定ファイル（`spec-integrator.yaml`）で明示的に定義する。
2. **トポロジカル・ドキュメント空間（DocGraph）**: ファイルやセクション、要求キーワードを有向グラフ空間としてモデル化し、トレーサビリティの追跡や局所サブグラフの抽出を行う。
3. **形式検証と仕様書のコロケーション**: 重要なコンポーネント仕様書に対応する形式検証モデル（pyModelChecking）を同階層（`formal/`）に配置し、CI で自動モデル検査を実行する。
4. **CI ファースト**: 高速な静的検証＋形式検証を標準ゲートとし、単一の Markdown レポートと明確な終了コードを出力する。

---

## 2. DocGraph の空間モデル

DocGraph は、ドキュメント群の物理的構造と論理的な意味空間を有向グラフ $G = (V, E)$ としてモデル化します。

```mermaid
graph TD
    subgraph DocSpace["文書・構造空間 (V_doc, V_sec)"]
        D0["[Doc: Tier 0] requirement_list.md"]
        S0["[Sec] #REQ_001 要件定義"]
        D1["[Doc: Tier 1] os_scheduler.md"]
        S1["[Sec] ## スケジューリング方針"]

        D0 -->|contains| S0
        D1 -->|contains| S1
    end

    subgraph ItemSpace["要求・概念空間 (V_item)"]
        K1["[Item] {REQ_COOS_SCHED}"]
    end

    S0 ==>|defines| K1
    S1 -.->|refers_to / refines| K1
    S1 -->|links_to| S0
```

### (1) ノード空間 $V$
$$V = V_{\text{doc}} \cup V_{\text{sec}} \cup V_{\text{item}}$$

- **文書ノード $V_{\text{doc}}$**: Markdown ファイル単位。所属 Tier $\tau(d) \in \{0, 1, 2, 3, \text{Meta}\}$、ファイルパス、ハッシュを保持。
- **セクションノード $V_{\text{sec}}$**: 見出し単位（`##`, `###` 等）の論理ブロック。本文テキスト、開始/終了行番号、コンテンツハッシュを保持。
- **要求・概念ノード $V_{\text{item}}$**: 要件 ID、プロトコル識別子、メタ方針、グローバル制約（`{KEYWORD}`）。

### (2) エッジ空間 $E$
$$E = E_{\text{contain}} \cup E_{\text{define}} \cup E_{\text{refer}} \cup E_{\text{link}}$$

- **`contains`**: ドキュメント $\to$ 見出し、見出し $\to$ 子見出しの包含木関係。
- **`defines`**: セクションがその要求・概念の正本（Source of Truth）として定義を宣言している関係。
- **`refers_to`**: 設計セクションがその要求・概念を前提として実装・具体化・制約遵守している関係。
- **`links_to`**: Markdown 相対リンク `[text](path.md#anchor)` による直接参照。

### (3) 局所サブグラフ $G_r$ の抽出（LLM 評価空間）
特定の要件・キーワード $r \in V_{\text{item}}$ に対し、定義元セクション群 $\text{Def}(r)$ と参照設計セクション群 $\text{Ref}(r)$ を抽出します。定義元は各文書内の `<!-- definition: {Keyword} -->` 宣言から取得し、各定義セクションと各参照セクションを1組ずつ評価します。

リンクペアレビューでは、定義の内容・配置・単一正本性と、対応する参照セクションの `traceability` リンクを評価します。各問い合わせには定義セクションと参照セクションを1つずつ含め、別の参照セクションは含めません。これにより、LLM as a Judge に与える**役割を区別したセクション単位の評価コンテキスト**を生成します。

参照節では、独立した一行の HTML コメントでキーワードごとに関係を宣言できる。

```markdown
<!-- traceability: {QueueLimit} {QueueOwner} -->
<!-- obligation: {"source":"QueueLimit","relation":"bounds","target":"push","scope":"normal"} -->
```

`source` は同じ節の参照キーワード、`relation` は下表のいずれかとする。`target`、`scope`、`property` は任意の空でない文字列、`tests` は任意の空でない試験名の配列である。同じ節とキーワードへの複数宣言、未参照の宣言、未知の型やフィールド、不正な JSON は `TRACE-INVALID-OBLIGATION` で報告する。コードブロック内の例は宣言に含めない。

| 関係 | 審査で確認する内容 |
| --- | --- |
| `refines` | 受理する入力と許される実行履歴 |
| `realizes` | 操作の型、所有権、成功時と失敗時の条件 |
| `bounds` | 単位、構成、負荷、上限の比較方向 |
| `preserves` | 途中の公開や失敗を含む不変条件 |
| `observes` | 観測が同じでも結果が異なる履歴の有無 |
| `assumes` | 前提の供給者、有効期間、失効 |
| `discharges` | 証拠の対象命題、仮定、版、適用範囲 |

リンクペアの本文を短縮する前に両節から宣言を除き、参照節の該当する宣言だけを `state.link_obligation` に入れる。上の例では `QueueOwner` にこのフィールドは付かない。宣言は審査対象の主張として扱い、関連する設問に限り型ごとの観点を用いる。宣言の存在から実行や証明の成立を推論しない。


---

同じ文書の `evidence` で同じ種別を繰り返すと、出現順に全項目を保持する。ファイル名は宣言元のディレクトリ、文書ルート、プロジェクトルートの順に解決する。先行する宣言の欠落も検査し、Lean の禁止語検査は各形式証拠に適用する。

## 3. 設定ファイル仕様 (`spec-integrator.yaml`)

プロジェクトルートに配置する設定ファイルのスキーマ仕様です。

```yaml
version: "1.0"

project:
  name: "Fireball Hypervisor"
  docs_root: "docs"
  cache_db: ".spec-integrator/doc_cache.db"

# ドキュメント階層と Tier 定義
tiers:
  - tier: 0
    name: "Requirements"
    path_pattern: "docs/requires/**/*.md"
    description: "システム要求仕様書（正本）"

  - tier: 1
    name: "Core & Interface"
    path_pattern: "docs/components/tier1_*/**/*.md"
    description: "システムコア・共通インターフェース仕様書"

  - tier: 2
    name: "Runtime & Engine"
    path_pattern: "docs/components/tier2_*/**/*.md"
    description: "実行エンジン・JIT仕様書"

  - tier: 3
    name: "Platform & HAL"
    path_pattern: "docs/components/tier3_*/**/*.md"
    description: "ハードウェア・プラットフォーム抽象化仕様書"

  - tier: "meta"
    name: "Architecture & Plans"
    path_pattern: "docs/{architecture,plans}/**/*.md"
    description: "全体アーキテクチャ・開発計画"

# 形式検証 (pyModelChecking) の設定
formal_verification:
  model_dir_name: "formal"           # 各コンポーネントディレクトリ配下のモデル配置先
  tag: "{VERIFY_FORMAL}"             # 形式検証を要求するメタデータタグ
  timeout_seconds: 30

# LLM as a Judge の設定
llm_judge:
  tag: "{VERIFY_LLM}"
  default_backend: "local"            # ローカル Ollama の型付き判定モデル
  backends:
    cloud_decision:
      api_key_env: "OPENROUTER_API_KEY"
      endpoint: "https://openrouter.ai/api/alpha/decisions"
      model: "perplexity/pplx-decider-v1.3:free"
    local:
      protocol: "system_one"
      endpoint: "http://localhost:11434/v1/systemone"
      model: "nimble-v3:9b-q4_K_M"
      requires_api_key: false
      context_window_tokens: 32768
    strata:
      protocol: "openai_chat"
      endpoint: "http://127.0.0.1:8080/v1/chat/completions"
      model: "Strata/Qwen4-35B-A3B"
      requires_api_key: false
      context_window_tokens: 131072
      timeout_seconds: 180
      extra_body:
        chat_template_kwargs:
          enable_thinking: false

embeddings:
  endpoint: "http://localhost:11434"

terminology:
  embedding_model: "qwen3-embedding"
```

バックエンドのプロトコルは `protocol`（`"system_one"` または `"openai_chat"`、既定値 `"system_one"`）で選択する。`cloud_decision` と `local` は System One 形式のチェックシートを処理し、説明文や引用箇所を生成しないため結果の `reason` は空文字 `""` となる。一方、`cloud_chat` や `strata` のような `openai_chat`（OpenAI 互換 Chat Completions API）バックエンドは JSON 応答内の `reason` を検証して保存する。既定のバックエンドは `local` であり、`--backend cloud_decision` や `--backend cloud_chat`、`--backend strata` で切り替えられる。Nimble（`local`）の結果はバックエンド固有のスコアとして扱い、正答確率とはみなさない。LLM監査の実行はバックエンドに関係なく、ユーザーから明示的な指示があった場合に限る。

System Oneのリクエスト本文は64 KiBまでである。`llm_judge.section_char_budget` は各セクションの文字数を制限し、コンテキスト長は変更しない。

Ollama埋め込みのAPI呼び出し、バッチ、および再試行の契約は[ツールリファレンス](../README.md#7-assess-risk-and-derive-verification-obligations-risk)に記載する。

モデルのコンテキスト長を変更する場合は、OllamaのModelfileで `PARAMETER num_ctx` を指定したモデルを作る。バックエンド設定の `model` と `context_window_tokens` を新しいモデルに合わせる。

リスク評価は定義・参照を各最大4セクションに標本化する。各セクションは `500文字 × (context_window_tokens / 8,192)` または設定された `section_char_budget` の小さい方に抑える。標準設定では各最大4,000文字となる。本文上限に近づく場合はさらに短縮し、省略・短縮した範囲を保存済み評価の要約に記録する。

各レビュー基準は次のいずれかに分類される。`confirmed_violation` は設定された重大度で判定し、`possible_violation` と `insufficient_context` は WARN、`documented_open_issue` と `improvement_suggestion` は INFO、`no_issue` は結果詳細へ追加しない。

- `confirmed_violation`: 明確に確認できる違反
- `possible_violation`: 違反の可能性があり、人手の確認が必要
- `documented_open_issue`: 文書が未解決・検討中と明記する事項
- `insufficient_context`: 島内の情報だけでは判断できない事項
- `improvement_suggestion`: 違反ではないが改善案がある事項
- `no_issue`: 指摘事項なし

---

## 4. ドキュメント記述規約とタグ

### (1) キーワード記法
- 文書内の各セクション見出しまたは本文末尾に `{KEYWORD_NAME}` を記述します。
- **分類ルール**:
  - `META_*`: システム横断の非機能要件・設計方針。Tier 方向制約を受けず、どのドキュメントからも参照可能。
  - `GLOBAL_*`: 広域ポリシー。複数 Tier で共有可能。
  - ローカルキーワード: 個別要件・仕様 ID。定義元（Tier 0）に存在し、下位 Tier で参照されなければならない。

### (2) 検証レベル指定タグ
- **`{VERIFY_FORMAL}`**:
  - 設計仕様書内に付与することで、該当コンポーネントの `formal/` フォルダ内に pyModelChecking モデルスクリプトが存在し、モデル検査が PASS することを義務付けます。
- **`{VERIFY_LLM}`**:
  - 設計仕様書内に付与することで、LLM 監査（`llm-single-review` / `llm-keyword-review`）実行時に対象ドキュメントや関連サブグラフのセマンティック監査を実行します。
- **`{VERIFY_WIT}`**:
  - 設計仕様書内に付与することで、コンポーネント配下の WIT 定義を検査し、構文・型整合性を検証します。

---

## 5. 品質ゲート（Quality Gates）と合否判定

`spec-integrator check-doc` は以下の 8 つのゲートを順に検証し、**エラー 0 件**の場合のみ終了コード `0`（PASS）を返します。1 件でもエラーがあれば終了コード `1`（FAIL）となります。

| ゲート | 検証内容 | FAIL となる条件 |
| :--- | :--- | :--- |
| **Format Gate** | Markdown 相対リンク、見出しアンカー、ファイルリンク形式（ベースネーム強制）、Mermaid 構文（QuickJS 実行）の存在検証 | リンク先ファイルが存在しない、アンカー不達、Mermaid 構文破綻 |
| **Traceability Gate** | キーワードの未定義参照および要件未参照の検証 | 定義元にない `{KEYWORD}` が参照されている、または Tier 0 要件が下位で 1 度も参照されていない |
| **Hierarchy Gate** | Tier 階層依存（上位から下位への詳細化原則）の検証 | 上位 Tier (N) が下位 Tier (N+1, N+2) の具象定義を直接参照（逆流依存）している |
| **Formal Gate** | `{VERIFY_FORMAL}` 対象の形式モデル検査（pyModelChecking / 変異検査） | モデルファイルが存在しない、構文エラー、CTL 不変条件の検証失敗、空虚な命題の検出 |
| **WIT Gate** | `{VERIFY_WIT}` 対象の WebAssembly Interface Types 定義の構文・整合性検証 | WIT ファイルの構文エラーや型不整合 |
| **Evidence Gate** | 主張と成果物（証跡ファイル、ベンチマーク）の裏付け検証 | 宣言された形式モデルやベンチマークコードが存在しない |
| **Obligation Gate** | リスク評価（`risk`）によって課された `{VERIFY_LLM}` 検証義務の履行状況検証 | 高リスクキーワードへの検証タグ欠落、または記録済み LLM 判定の FAIL。LLM 評価の未実施・未固定・陳腐化・対象漏れは警告 |
| **Consistency Gate** | 連動修正の未伝播、シンボル値の不一致、旧値の残存検証 | 同一シンボルの不一致や禁止パターンの残存 |

この表は `check-doc` の文書ゲートを示す。

---

## 6. 形式検証（pyModelChecking）連携仕様

各コンポーネント配下の `formal/` ディレクトリに、`pyModelChecking` を用いた検証スクリプトを配置します。

### スクリプト記述例 (`docs/components/tier1_core/formal/coos_channel_model.py`)
```python
from pyModelChecking import Kripke
from pyModelChecking.CTL import modelcheck, AG, Not, And, AtomicProposition


def build_model():
    S = ["s0", "s1", "s2"]
    S0 = {"s0"}
    R = [("s0", "s1"), ("s1", "s2"), ("s2", "s0")]
    L = {"s0": {"idle"}, "s1": {"busy"}, "s2": {"done"}}
    return Kripke(S=S, S0=S0, R=R, L=L)


def verify():
    km = build_model()
    # 相互排除等の不変条件を検証
    phi = AG(Not(And(AtomicProposition("idle"), AtomicProposition("busy"))))
    sat = modelcheck(km, phi)
    is_valid = km.S0.issubset(sat)
    return {
        "status": "PASS" if is_valid else "FAIL",
        "invariants": [{"formula": str(phi), "satisfied": is_valid}],
    }


if __name__ == "__main__":
    res = verify()
    print(res)
    exit(0 if res["status"] == "PASS" else 1)
```

`spec-integrator` はこの `verify()` 関数をロード・実行し、結果をパースして Formal Gate の判定とレポートに記録します。

---

## 7. SQLite データベーススキーマ

パースした構造情報および監査キャッシュは SQLite（`.spec-integrator/doc_cache.db`）に永続化されます。

```sql
CREATE TABLE documents (
    file_path TEXT PRIMARY KEY,
    tier INTEGER,
    component TEXT,
    content_hash TEXT,
    updated_at TEXT
);

CREATE TABLE sections (
    section_id TEXT PRIMARY KEY,      -- "rel_path#Heading"
    file_path TEXT,
    heading TEXT,
    level INTEGER,
    line_start INTEGER,
    line_end INTEGER,
    body_text TEXT,
    content_hash TEXT,
    FOREIGN KEY(file_path) REFERENCES documents(file_path)
);

CREATE TABLE keywords (
    keyword TEXT PRIMARY KEY,
    category TEXT,                    -- "local", "meta", "global"
    defined_in_file TEXT,
    defined_in_section TEXT,
    description TEXT
);

CREATE TABLE keyword_references (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    keyword TEXT,
    file_path TEXT,
    section_id TEXT,
    relation_type TEXT,               -- "defines" または "refers_to"
    line_number INTEGER,
    FOREIGN KEY(keyword) REFERENCES keywords(keyword),
    FOREIGN KEY(section_id) REFERENCES sections(section_id)
);

CREATE TABLE document_links (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source_file TEXT,
    source_line INTEGER,
    target_path TEXT,
    target_anchor TEXT,
    is_valid INTEGER
);

CREATE TABLE formal_models (
    component TEXT PRIMARY KEY,
    model_path TEXT,
    framework TEXT,
    status TEXT,
    checked_at TEXT
);

CREATE TABLE audit_cache (
    hash_key TEXT PRIMARY KEY,
    rule_code TEXT,
    target_id TEXT,
    status TEXT,
    reason TEXT,
    updated_at TEXT
);

CREATE TABLE judge_evaluations (
    run_type TEXT NOT NULL,
    item_id TEXT NOT NULL,
    item_label TEXT NOT NULL,
    check_id TEXT NOT NULL,
    location TEXT NOT NULL,
    classification TEXT NOT NULL,
    severity TEXT,
    confidence REAL NOT NULL CHECK (confidence >= 0.0 AND confidence <= 1.0),
    reason TEXT NOT NULL DEFAULT '',
    covered_files TEXT NOT NULL,
    generated_at TEXT NOT NULL,
    backend TEXT NOT NULL,
    PRIMARY KEY (run_type, item_id, check_id, location, backend)
);

CREATE INDEX idx_judge_evaluations_confidence
    ON judge_evaluations (confidence DESC);
```

型付き判定バックエンドやチャットバックエンドの結果をチェック単位で記録する。`system_one` バックエンド（`cloud_decision` / `local`）では `reason` は空文字 `""` となり、`openai_chat` バックエンド（`cloud_chat` / `strata` 等）では判定理由が保存される。バックエンド固有のスコアは0.0〜1.0の実数で保存する。`llm-findings --min-confidence 0.70` は既定バックエンドだけを検索する。`--backend local` や `--backend strata` で対象バックエンドを切り替えられる。

---

## 8. CLI コマンドリファレンス

### (1) `spec-integrator check-doc`
ドキュメントの静的整合性・トレーサビリティ・Tier 依存関係、WIT 定義、および形式検証（8大ゲート）を一括実行します。

```bash
spec-integrator check-doc [OPTIONS] [FILES...]
```
- **オプション**:
  - `-c, --config PATH`: 設定ファイルパス（デフォルト: `spec-integrator.yaml`）
  - `-r, --report PATH`: Markdown レポート出力先（デフォルト: `reports/doc_report.md`）
  - `--clean`: キャッシュ DB を初期化してフルスキャン実行

### (2) `spec-integrator build`
ドキュメント群の DocGraph 構造を走査し、SQLite データベースおよび TF-IDF 用語インデックスを構築します。

```bash
spec-integrator build [OPTIONS] [FILES...]
```
- **オプション**:
  - `-c, --config PATH`: 設定ファイルパス
  - `--clean`: キャッシュ DB を初期化して再構築

### (3) `spec-integrator format-doc`
Markdown ドキュメントの末尾空白除去や改行コード正規化を行います。

```bash
spec-integrator format-doc [OPTIONS] [FILES...]
```

### (4) `spec-integrator risk`
各要求／設計キーワードの複雑度・設計リスクを LLM でスコアリングし、検証義務台帳をキャッシュ DB に記録します。

```bash
spec-integrator risk [OPTIONS]
```
- **オプション**:
  - `-c, --config PATH`: 設定ファイルパス
  - `--backend NAME`: チェックシートの判定バックエンド（`spec-integrator.yaml` に定義したバックエンド名または `mock`）。`system_one`（`cloud_decision` / `local`）では `reason` が空文字 `""`、`openai_chat`（`cloud_chat` / `strata` 等）では根拠説明が保存される
  - `--model TEXT`: モデル名の明示的オーバーライド
  - `-r, --report PATH`: リスクレポート出力先

### (5) `spec-integrator llm-word`
TF-IDF 抽出キーワードのエンベディング類似度および LLM による文脈判定で、用語表記揺れ・タイポを検出します。

```bash
spec-integrator llm-word [OPTIONS]
```
- **オプション**:
  - `--quick`: 用語の LLM 文脈判定をスキップする。未作成の埋め込みがある場合は Ollama を呼び出す
  - `--threshold FLOAT`: 類似度判定閾値
  - `--backend NAME`: 用語判定バックエンド（既定値は設定の `llm_judge.default_backend`）
  - `--model TEXT`: 用語判定モデルの上書き
  - `--embedding-model TEXT`: 埋め込みモデルの上書き

### (6) `spec-integrator llm-single-review`
単一ドキュメント内の全セクションまたは指定ファイルの内部一貫性・未裏付け主張を LLM でセマンティック監査します。

```bash
spec-integrator llm-single-review [OPTIONS]
```
- **オプション**:
  - `-f, --file PATH`: 監査対象のドキュメントファイルパス
  - `--check CHECK_ID`: 実行する監査チェック ID を限定
  - `--list-checks`: 有効な監査チェック一覧を表示
  - `--dry-run`: LLM を呼び出さずにプロンプトを標準出力

### (7) `spec-integrator llm-keyword-review`
高リスクキーワードごとに、定義セクションと参照セクションのペアを LLM で監査します。複数の参照がある場合は、定義セクションを各参照と組み合わせて個別に評価します。

```bash
spec-integrator llm-keyword-review [OPTIONS]
```
- **オプション**:
  - `--keyword KEYWORD`: 監査対象の高リスクキーワードを明示指定
  - `--min-risk INT`: 監査対象とする最小リスクスコア閾値
  - `--check CHECK_ID`: 実行する監査チェック ID を限定

### (8) `spec-integrator llm-findings`
DBに保存されたLLM判定をバックエンド固有スコアと分類で検索します。LLM APIは呼び出しません。

```bash
spec-integrator llm-findings --min-confidence 0.70
spec-integrator llm-findings --min-confidence 0.70 --run-type llm-keyword-review
spec-integrator llm-findings --min-confidence 0.70 --all-outcomes --limit 0
spec-integrator llm-findings --backend local --min-confidence 0.70
```
- **オプション**:
  - `--min-confidence FLOAT`: 最小バックエンド固有スコア（0.0〜1.0、既定値: 0.70）
  - `--backend NAME`: 判定バックエンド。既定値は `llm_judge.default_backend`
  - `--classification OUTCOME`: 分類を限定。複数指定できる
  - `--all-outcomes`: 問題なし・文脈不足なども含める
  - `--run-type TYPE`: 監査コマンド／モードを限定
  - `--limit INT`: 最大表示件数。0は全件

### (9) `spec-integrator graph`
DocGraph の抽出・可視化を行います。

```bash
spec-integrator graph [OPTIONS]
```
- **オプション**:
  - `-c, --config PATH`: 設定ファイルパス
  - `-f, --format [mermaid|json]`: 出力フォーマット（デフォルト: `mermaid`）
  - `-o, --out PATH`: 出力先ファイルパス（未指定時は標準出力）

### (10) `spec-integrator init`
カレントディレクトリに `spec-integrator.yaml` の雛形を生成します。

```bash
spec-integrator init
```

---

## 9. CI/CD (GitHub Actions) 連携例

`.github/workflows/document_audit.yml`:

```yaml
name: Document Specification Verification

on:
  push:
    branches: [ main, develop ]
  pull_request:
    branches: [ main, develop ]

jobs:
  spec-audit:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          submodules: true

      - name: Set up Python
        uses: actions/setup-python@v5
        with:
          python-version: "3.12"

      - name: Install spec-integrator
        run: |
          pip install -e tools/spec-integrator

      - name: Run Spec Verification & Generate Report
        run: |
          spec-integrator check-doc --config spec-integrator.yaml --report reports/doc_report.md

      - name: Add Report to GitHub Actions Step Summary
        if: always()
        run: |
          cat reports/doc_report.md >> $GITHUB_STEP_SUMMARY
```
