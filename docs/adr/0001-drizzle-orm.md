# ADR-0001：資料存取層使用 Drizzle ORM，而非 TypeORM

- 狀態：已採用
- 日期：2026-11-27

## 情境

- 大量使用 PostgreSQL 特有語法：額度扣除的 `ON CONFLICT ... DO UPDATE ... WHERE`、`jsonb` 欄位、任務領取的 `FOR UPDATE SKIP LOCKED`。
- 前後端透過 `packages/contracts` 共用型別，資料層型別必須精確。
- NestJS 12 已改為 ESM；後端主機只有 2 GiB 記憶體。

## 決定

使用 Drizzle ORM 與 drizzle-kit。schema 放在 `packages/db`，以自訂的 `DbModule` provider 注入 NestJS（`apps/api/src/infra/db.module.ts`）。

## 理由

| 面向                | Drizzle                                                                       | TypeORM                                                                 |
| ------------------- | ----------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| 型別                | 由 schema 與 select 欄位自動推導查詢結果型別                                  | entity class；未載入的關聯型別上仍顯示為存在，`getRawMany()` 回傳 `any` |
| PostgreSQL 特有語法 | API 貼近 SQL；`onConflictDoUpdate` 支援 `setWhere`，其餘用 `sql` 樣板安全內嵌 | upsert 不支援帶條件的更新，常需退回原生 SQL 並失去型別                  |
| 遷移                | drizzle-kit 產生可讀的 `.sql` 檔，review 時看得到實際 SQL                     | 可自動產生；`synchronize: true` 在正式環境有風險                        |
| 執行期              | 無 decorator 與 reflect-metadata，ESM 友善、套件輕                            | 依賴 decorator 與 metadata；lazy loading 容易寫出 N+1                   |
| NestJS 整合         | 無官方模組，需自寫約 20 行的 provider                                         | 官方 `@nestjs/typeorm`，Repository 模式與 Nest 風格一致                 |

## 代價

- 少了 NestJS 官方整合，交易管理（transaction）要自己包一層 helper。
- NestJS 社群範例多以 TypeORM 為主，新成員需要先熟悉 Drizzle 的寫法。

## 驗證方式

額度扣除與任務領取的查詢不寫任何原生 SQL 字串、全程有型別；若之後有超過三處必須繞過 ORM，重新評估。
