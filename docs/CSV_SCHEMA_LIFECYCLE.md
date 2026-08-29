# CSV Ingestion, Schema Derivation, & Agentic Consumption Lifecycle

This document provides a detailed technical walkthrough of how dataset files (specifically CSVs) are uploaded, cleaned, parsed, stored, and loaded into DuckDB, and how the derived schema is dynamically supplied to the agentic subsystems.

---

## 1. Sequence Diagram: Upload, Preprocess, and Ingest

Below is the complete sequence diagram mapping out how a CSV file progresses from client-side upload to backend parsing, user-approved preprocessing, metadata extraction, cloud storage persistence, and local database loading.

```mermaid
sequenceDiagram
    autonumber
    actor User as User / Client UI
    participant UploadRoute as upload.ts
    participant PreprocessRoute as preprocess.ts
    participant FileHandler as fileHandler.ts
    participant Preprocessor as preprocessor.ts
    participant SchemaExtractor as schema.ts
    participant DB as database.ts (DuckDB)
    participant R2 as R2 Object Storage
    participant MongoDB as MongoDB

    %% Phase 1: Upload and initial processing
    rect rgb(30, 41, 59)
        Note over User, UploadRoute: Phase 1: Upload & Initial Issue Detection
        User->>UploadRoute: POST /api/upload (file buffer)
        activate UploadRoute
        UploadRoute->>FileHandler: parseBuffer(buffer, filename)
        activate FileHandler
        FileHandler-->>UploadRoute: ParsedRow[]
        deactivate FileHandler
        UploadRoute->>Preprocessor: detectIssues(rows)
        activate Preprocessor
        Note over Preprocessor: Runs Auto-Fixes (Duplicates, Empty Rows, Whitespace)<br/>Identifies Medium Issues (Nulls, Currency, Mixed Dates)
        Preprocessor-->>UploadRoute: [cleanedRows, autoFixes, mediumIssues]
        deactivate Preprocessor
        Note over UploadRoute: Store in memory cache:<br/>sessions.set(tempId, { dfPreprocessed: cleanedRows })
        UploadRoute-->>User: JSON Response (temp_id, row/col count, auto_fixes, issues)
        deactivate UploadRoute
    end

    %% Phase 2: Confirmation and Applying approved steps
    rect rgb(15, 23, 42)
        Note over User, PreprocessRoute: Phase 2: Apply approved fixes & Ingest
        User->>PreprocessRoute: POST /api/preprocess/apply (session_id, approved_step_ids)
        activate PreprocessRoute
        Note over PreprocessRoute: Retrieve dfPreprocessed from sessions cache
        PreprocessRoute->>Preprocessor: applyDecisions(dfPreprocessed, approved_step_ids)
        activate Preprocessor
        Preprocessor-->>PreprocessRoute: [cleanedRows, appliedResults]
        deactivate Preprocessor
        
        PreprocessRoute->>SchemaExtractor: extractSchema, assessDataQuality, suggestMetrics, detectAnomalies
        activate SchemaExtractor
        Note over SchemaExtractor: Maps Types (TEXT, INTEGER, REAL, etc.)<br/>Outliers (Z-score > 3), Quality metrics
        SchemaExtractor-->>PreprocessRoute: { schema, quality, metrics, anomalies }
        deactivate SchemaExtractor

        %% Storage & Database Ingestion
        PreprocessRoute->>R2: putObject(datasetKey, csvBytes)
        PreprocessRoute->>MongoDB: createOrUpdateSession(metadata + datasetKey)
        
        PreprocessRoute->>DB: loadFromCsv(tmpCsv, tableName)
        activate DB
        Note over DB: DROP & CREATE TABLE AS SELECT * FROM read_csv_auto()
        DB-->>PreprocessRoute: table loaded
        deactivate DB
        
        Note over PreprocessRoute: registerRuntimeSession in sessions cache:<br/>{ db, tables: { [tableName]: { rows, schema, quality, anomalies } }, semanticLayer }
        PreprocessRoute-->>User: Confirmation & derived schema details
        deactivate PreprocessRoute
    end
```

---

## 2. Ingestion & Preprocessing Steps

The processing pipeline is divided into two operational phases to balance automation with user control.

### Phase A: Auto-Fixing (Zero Risk)
When a file is uploaded to `POST /api/upload` (handled by [upload.ts](file:///c:/Users/BIT/Documents/Super_Coding/Projects/AgenticDatatalkJS/AgenticDatatalk/backend-node/src/routes/upload.ts)), the system immediately executes the following auto-fixes:
1. **Empty Row Deletion**: Rows where every cell is null, undefined, or empty are discarded.
2. **Duplicate Row Deduplication**: Exact duplicate records are removed (keeping only the first instance).
3. **Extra Whitespace Stripping**: Leading/trailing spaces in text columns are trimmed.

These steps are executed via `detectIssues()` in [preprocessor.ts](file:///c:/Users/BIT/Documents/Super_Coding/Projects/AgenticDatatalkJS/AgenticDatatalk/backend-node/src/core/preprocessor.ts).

### Phase B: Interactive Corrections (Medium Risk)
The system flags the following issue patterns for review, allowing the user to select which decisions to apply upon confirmation (`POST /api/preprocess/apply` handled by [preprocess.ts](file:///c:/Users/BIT/Documents/Super_Coding/Projects/AgenticDatatalkJS/AgenticDatatalk/backend-node/src/routes/preprocess.ts)):
* **Numeric Values Stored as Text**: Fields containing symbols (`£`, `$`, `€`, `%`, `,`) and numbers are converted into float values.
* **Missing Value Filling**: Missing cells in a column are filled with either the calculated median (if numeric) or `"Unknown"` (if categorical).
* **Mixed/Non-Standard Dates**: Columns with date-like names are parsed and standardises to `YYYY-MM-DD` ISO format.

---

## 3. Schema Derivation Engine

The core metadata-extraction logic resides in [schema.ts](file:///c:/Users/BIT/Documents/Super_Coding/Projects/AgenticDatatalkJS/AgenticDatatalk/backend-node/src/core/schema.ts). When a dataset is finalized, it derives several metadata layers:

### Column Type Mapping (`mapType`)
The backend derives SQL-equivalent types from the raw JavaScript row objects dynamically:
* **`BOOLEAN`**: Columns where all non-null values are either booleans, `0`, or `1`, containing at least one true boolean.
* **`INTEGER`**: Columns where all non-null values are numbers and integers (`Number.isInteger()`).
* **`REAL`**: Columns where all non-null values are numeric but contain decimal components.
* **`DATETIME`**: String columns where the values match a standard datetime pattern (`/^\d{4}-\d{2}-\d{2}/`).
* **`TEXT`**: Default fallback type for any string or mixed-content columns.

```typescript
function mapType(values: (string | number | boolean | null)[]): ColumnSchema['type'] {
  const nonNull = values.filter((v) => v !== null && v !== undefined && v !== '');
  if (nonNull.length === 0) return 'TEXT';
  const allBool = nonNull.every((v) => typeof v === 'boolean' || v === 0 || v === 1);
  if (allBool && nonNull.some((v) => typeof v === 'boolean')) return 'BOOLEAN';
  if (nonNull.every((v) => typeof v === 'number' && Number.isInteger(v))) return 'INTEGER';
  if (nonNull.every((v) => typeof v === 'number')) return 'REAL';
  const sample = String(nonNull[0]);
  if (/^\d{4}-\d{2}-\d{2}/.test(sample)) return 'DATETIME';
  return 'TEXT';
}
```

### Additional Schema Metrics
* **Missing Value Ratio**: Tracks `missing_pct` per column. If missing values exceed 20%, an issue is flagged.
* **Data Quality Score**: Calculates an overall rating (0–100) based on:
  $$\text{Score} = 100 - \text{Total Missing Ratio} - \text{Duplication Penalty}$$
* **Suggested Metrics**: Automatically proposes semantic aggregations (e.g. `SUM(col)` and `AVG(col)` for all detected `INTEGER` or `REAL` columns).
* **Statistical Anomalies (Outlier Detection)**: Computes column-wise mean ($\mu$) and standard deviation ($\sigma$). Values where:
  $$|x - \mu| > 3\sigma$$
  are categorized as outliers and reported.

---

## 4. Agentic Ingestion & Prompts

When a user interacts with the system, the orchestrator ([orchestrator.ts](file:///c:/Users/BIT/Documents/Super_Coding/Projects/AgenticDatatalkJS/AgenticDatatalk/backend-node/src/agents/orchestrator.ts)) retrieves the combined session schema and injects it directly into the AI system prompts.

```mermaid
graph TD
    User([User Question]) --> Orchestrator[orchestrator.ts]
    Orchestrator --> GetSession{sessions.has(id)?}
    GetSession -- No (Cold Start) --> Rehydrate[runtime.ts: getRuntimeSession]
    Rehydrate --> FetchDB[(Fetch CSV from R2 & Metadata from Mongo)]
    FetchDB --> LoadDuckDB[(Re-import into DuckDB & Derive Schema)]
    LoadDuckDB --> CacheSession[Cache in memory sessions Map]
    GetSession -- Yes (Cached) --> FetchActive[Fetch Session from Map]
    CacheSession --> GetCombined[sessionContext.ts: getCombinedSchema]
    FetchActive --> GetCombined
    
    GetCombined --> Classifier[classifier.ts: classifyQuestion]
    Classifier --> Routing{Routing Decision}
    
    Routing -- sql_query --> SQLAgent[sqlAgent.ts]
    Routing -- visualization --> SQLAgent
    Routing -- statistical_analysis --> CodeAgent[codeAgent.ts]
    Routing -- forecasting/modeling --> ModelAgent[modelAgent.ts]
    Routing -- general/describe --> GeneralAgent[generalAgent.ts]

    %% Injection details
    subgraph Schema Injection Context
        SQLAgent -. Injects schema SQL types .-> DuckDBSQL[DuckDB SQL generation]
        CodeAgent -. Injects pandas df columns .-> PythonCode[Python execution in sidecar]
        ModelAgent -. Automatically maps numeric inputs .-> MLModels[Scikit-Learn/Statsmodels]
        GeneralAgent -. Renders Markdown list of fields .-> DescribeDataset[A Glance at your dataset]
    end
```

### Ingestion Details by Sub-Agent:

#### 1. The Routing Classifier ([classifier.ts](file:///c:/Users/BIT/Documents/Super_Coding/Projects/AgenticDatatalkJS/AgenticDatatalk/backend-node/src/agents/classifier.ts))
In order to classify the user's intent, the Classifier receives a compact JSON schema string indicating columns and types:
```typescript
const schemaSummary = JSON.stringify(
  schema.map((s) => ({ name: s.name, type: s.type, table: (s as any).table ?? '' })),
  null,
  2
);
```
**System Prompt Context:**
```markdown
Schema: [
  { "name": "loan_amount", "type": "REAL", "table": "loan_portfolio" },
  { "name": "status", "type": "TEXT", "table": "loan_portfolio" }
]
```

#### 2. The SQL Generation Agent ([sqlAgent.ts](file:///c:/Users/BIT/Documents/Super_Coding/Projects/AgenticDatatalkJS/AgenticDatatalk/backend-node/src/agents/sqlAgent.ts))
Uses SQL type schemas to generate compatible queries:
```typescript
function buildSchemaStr(session: Session): string {
  return Object.entries(session.tables ?? {}).map(([table, meta]) => {
    const cols = meta.schema.map((c) => `${c.name} (${c.type})`).join(', ');
    return `${table}(${cols})`;
  }).join('\n');
}
```
**System Prompt Context:**
```markdown
Schema:
loan_portfolio(loan_id (INTEGER), loan_amount (REAL), status (TEXT))
```
This forces the model to construct exact, executable DuckDB SQL queries without guessing data formats or using columns that do not exist.

#### 3. The Python Code Agent ([codeAgent.ts](file:///c:/Users/BIT/Documents/Super_Coding/Projects/AgenticDatatalkJS/AgenticDatatalk/backend-node/src/agents/codeAgent.ts))
Generates analysis scripts (executed inside the Python sidecar):
```typescript
const schemaStr = schema.map((c) => `${c.name} (${c.type})`).join(', ');
```
**System Prompt Context:**
```markdown
You are a Python data analyst. The session's first DataFrame is already loaded as 'df'...
Schema: loan_id (INTEGER), loan_amount (REAL), status (TEXT)
```

#### 4. The Predictive Model Agent ([modelAgent.ts](file:///c:/Users/BIT/Documents/Super_Coding/Projects/AgenticDatatalkJS/AgenticDatatalk/backend-node/src/agents/modelAgent.ts))
Automatically maps fields during forecasting or classification tasks:
```typescript
export function autoMapColumns(schema: ColumnSchema[], requiredFeatures: string[]): Record<string, string> {
  const numericCols = schema.filter((c) => ['INTEGER', 'REAL'].includes(c.type)).map((c) => c.name);
  // Matches features to columns using heuristics
}
```

---

## 5. Session Rehydration (Cold Starts)

To avoid keeping database instances and datasets in-memory indefinitely, cached runtime sessions are automatically evicted on timeout/reboot. When a new chat query arrives:
1. [runtime.ts](file:///c:/Users/BIT/Documents/Super_Coding/Projects/AgenticDatatalkJS/AgenticDatatalk/backend-node/src/session/runtime.ts) checks for the session ID in the in-memory map.
2. If absent, it queries **MongoDB** to retrieve metadata (file details, R2 storage pointer keys, and table names).
3. It downloads the cleaned dataset file from **R2 Storage** into a buffer.
4. It parses the buffer to regenerate the structured memory representation.
5. It spins up a new instance of the **DuckDB Database Manager** and loads the dataset into it.
6. It dynamically re-extracts the schema, quality score, anomalies, and metrics.
7. The session is cached in-memory and returned to the Orchestrator, making the cold start invisible to the user.
