-- 应收/应付单税率快照（评审 E-R3-3）：单据生成时按往来单位主数据确定税率并保存，
-- 之后修改客户/供应商税率不再追溯改变已生成单据的凭证。旧单据为空，凭证引出时仍按当前主数据计算。
ALTER TABLE "fin_doc" ADD COLUMN "tax_rate" DECIMAL(6,4);
ALTER TABLE "fin_doc" ADD COLUMN "tax_rate_source" VARCHAR(16);
