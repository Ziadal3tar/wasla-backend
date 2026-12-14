-- Explicit local fixtures. Re-running must never reactivate a stopped route.
BEGIN;
INSERT INTO regions(name) VALUES ('ريف الدلتا · تجربة'),('القاهرة'),('الجيزة') ON CONFLICT DO NOTHING;
INSERT INTO villages(id,name,name_key,area,enabled,restricted) VALUES
 ('10000000-0000-4000-8000-000000000001','كفر النور','كفر النور','ريف الدلتا · تجربة',true,true),
 ('10000000-0000-4000-8000-000000000002','العزبة الجديدة','العزبة الجديدة','ريف الدلتا · تجربة',true,true),
 ('10000000-0000-4000-8000-000000000003','المعادي','المعادي','القاهرة',true,false),
 ('10000000-0000-4000-8000-000000000004','الدقي','الدقي','الجيزة',true,false)
 ON CONFLICT DO NOTHING;
INSERT INTO corridors(origin,destination,enabled)
 SELECT a.id,b.id,true FROM villages a CROSS JOIN villages b
 WHERE a.id='10000000-0000-4000-8000-000000000001' AND b.id='10000000-0000-4000-8000-000000000002'
 ON CONFLICT DO NOTHING;
INSERT INTO collection_methods(channel,destination,label)
 SELECT 'wallet','WASLA-TEST-ONLY','محفظة اختبار اصطناعية · لا تحوّل أموالًا حقيقية'
 WHERE NOT EXISTS(SELECT 1 FROM collection_methods);
COMMIT;
