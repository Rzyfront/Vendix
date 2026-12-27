-- Datos mínimos para «Topes de consultas» (QUI-1396). Se aplica sobre una base
-- recién creada y con las semillas de catálogo: empresa 2, tienda 3 (comercio) y
-- tienda 4 (restaurante). Los valores entre __DOBLE_GUION__ los cifra la prueba.
begin;
update stores set industries='{restaurant}' where id=4;
insert into store_settings(store_id,settings) values (3,'{}'),(4,'{}') on conflict do nothing;
insert into accounting_entities(organization_id,store_id,scope,fiscal_scope,name)
 select 2,id,'STORE','STORE',name from stores where id in (3,4) order by id;
create temp table ent as select id,store_id from accounting_entities where store_id in (3,4);
update store_settings set settings = settings
 || '{"timezone":"America/Bogota","currency":"COP","product_options":{"enabled":true}}'
 || jsonb_build_object('pos', coalesce(settings->'pos','{}') || '{"allow_anonymous_sales":true,"allow_alias_sales":true,"cash_register":{"enabled":true,"require_session_for_sales":true},"tips":{"enabled":true,"allow_tips":true}}')
 || jsonb_build_object('invoicing', coalesce(settings->'invoicing','{}') || '{"pos":{"auto_emit":false,"on_failure":"queue"}}')
 || jsonb_build_object('fiscal_status','{"invoicing":{"state":"ACTIVE"},"accounting":{"state":"ACTIVE"},"payroll":{"state":"INACTIVE"}}'::jsonb)
 || jsonb_build_object('fiscal_data','{"nit":"800987654","nit_dv":"3","legal_name":"Empresa de Prueba S.A.","person_type":"JURIDICA","tax_regime":"COMUN","tax_responsibilities":["O-13"],"fiscal_responsibilities":["O-13"],"fiscal_address":"Calle 1","municipality_code":"05001","department":"Antioquia","city":"Medellín","country":"CO","is_withholding_agent":false,"is_self_withholder":false}'::jsonb)
 where store_id in (3,4);
update inventory_locations set is_default=true where id in (select min(id) from inventory_locations where store_id in (3,4) group by store_id);
insert into fiscal_periods(organization_id,accounting_entity_id,name,start_date,end_date)
 select 2,id,'Prueba',date_trunc('year',now())-interval '1 year',date_trunc('year',now())+interval '2 year' from ent;

insert into official_uvt_values(year,value_cop,effective_from) select y,50000,make_date(y,1,1) from generate_series(2024,2060) y;

-- Factura electrónica (la DIAN la responde un doble dentro de la prueba)
insert into dian_configurations(organization_id,store_id,nit,nit_dv,software_id,software_pin_encrypted,certificate_password_encrypted,certificate_s3_key,certificate_expiry,certificate_uploaded_at,certificate_fingerprint,certificate_nit,environment,enablement_status,test_set_id,enablement_evidence,last_test_result,name,is_default,accounting_entity_id)
 select 2,store_id,'800987654','3','11111111-2222-3333-4444-55555555555'||store_id,'__PIN__','__CLAVE__','c/'||store_id||'.p12',now()+interval '2 year',now(),'f','800987654','production','enabled','99999999-2222-3333-4444-555555555555','{"success":true}','{"success":true,"dian_response":{"success":true}}','Principal',true,id from ent;
insert into invoice_resolutions(organization_id,store_id,resolution_number,resolution_date,prefix,range_from,range_to,current_number,valid_from,valid_to,technical_key_encrypted,accounting_entity_id,document_type,technical_key_fingerprint)
 select 2,store_id,'1876400000'||store_id,now()-interval '30 day','F'||store_id,1,900000,100000,now()-interval '30 day',now()+interval '1 year','__LLAVE__',id,'sales_invoice','k'||store_id from ent;

-- Catálogo
insert into brands(name,slug,store_id) select 'Marca '||s||g,'qb-marca-'||s||g,s from unnest(array[3,4]) s, generate_series(1,3) g;
insert into tax_categories(name,store_id,tax_type) values ('IVA prueba',3,'iva'),('INC prueba',4,'inc');
insert into tax_rates(tax_category_id,store_id,rate,name) select id,store_id,case store_id when 3 then 0.19 else 0.08 end,name from tax_categories where name like '% prueba';
insert into products(store_id,name,slug,sku,base_price,cost_price,product_type,brand_id)
 select s,'Producto '||g,'qb-'||s||'-'||g,'QB-'||s||'-'||g,1000+g*10,500+g,'physical',(select min(id) from brands where store_id=s) from unnest(array[3,4]) s, generate_series(1,40) g order by s,g;
insert into products(store_id,name,slug,sku,base_price,cost_price,product_type) select 4,'Plato '||g,'qb-pl-'||g,'QB-PL-'||g,15000+g*100,6000,'prepared' from generate_series(1,5) g;
insert into products(store_id,name,slug,sku,base_price,cost_price,product_type,is_ingredient,is_sellable) select 4,'Insumo '||g,'qb-in-'||g,'QB-IN-'||g,0,10+g,'physical',true,false from generate_series(1,5) g;
insert into product_tax_assignments(product_id,tax_category_id)
 select p.id,t.id from products p join tax_categories t on t.store_id=p.store_id and t.name like '% prueba' where p.sku like 'QB-%' and not p.is_ingredient;
insert into recipes(store_id,product_id,yield_quantity,yield_unit) select 4,id,1,'unidad' from products where sku like 'QB-PL-%' order by id;
insert into recipe_items(recipe_id,component_product_id,quantity) select r.id,p.id,1 from recipes r, products p where p.sku like 'QB-IN-%';
insert into stock_levels(product_id,location_id,quantity_on_hand,quantity_available,cost_per_unit)
 select p.id,l.id,1000000,1000000,p.cost_price from products p join inventory_locations l on l.store_id=p.store_id where p.sku like 'QB-%' order by p.id,l.id;
insert into inventory_cost_layers(organization_id,product_id,location_id,quantity_remaining,unit_cost,received_at)
 select 2,product_id,location_id,300000,cost_per_unit+g,now()-(g||' days')::interval from stock_levels sl join products p on p.id=sl.product_id, generate_series(1,3) g where p.sku like 'QB-%';
insert into product_option_groups(store_id,name,max_select) values (4,'Extras',3);
insert into product_options(store_id,group_id,name,price_delta,component_type,component_product_id,quantity) select 4,id,'Extra '||g,500,'ingredient',(select id from products where sku='QB-IN-1'),1 from product_option_groups, generate_series(1,3) g;
insert into product_option_group_assignments(store_id,group_id,product_id) select 4,g.id,p.id from product_option_groups g, products p where p.sku in ('QB-4-1','QB-4-2');
update products set available_for_ecommerce=true where store_id=4 and sku like 'QB-4-%';

-- Personas, medios de pago, caja
insert into users(username,email,password,first_name,last_name,organization_id,state) select 'qb-cli'||g,'qb'||g||'@example.invalid','x','Cliente',g::text,2,'active' from generate_series(1,3) g;
insert into user_roles(user_id,role_id) select u.id,r.id from users u, roles r where u.username like 'qb-cli%' and r.name='customer';
insert into store_users(store_id,user_id) select s,id from users, unnest(array[3,4]) s where organization_id=2 on conflict do nothing;
insert into store_payment_methods(store_id,system_payment_method_id,display_name,state) select s,id,display_name,'enabled' from unnest(array[3,4]) s, system_payment_methods on conflict do nothing;
insert into cash_registers(store_id,name,code) values (3,'Caja','QB3'),(4,'Caja','QB4');
insert into cash_register_sessions(cash_register_id,store_id,opened_by,opening_amount) select id,store_id,2,100000 from cash_registers where code like 'QB%';
insert into suppliers(organization_id,store_id,name,code,tax_id) values (2,3,'Proveedor','QBP','900111222');
insert into store_subscriptions(store_id,plan_id,paid_plan_id,state,effective_price,vendix_base_price,resolved_features,current_period_start,current_period_end)
 select s,p.id,p.id,'active',0,0,p.ai_feature_flags,now()-interval '1 day',now()+interval '30 day' from unnest(array[3,4]) s, (select * from subscription_plans where is_default limit 1) p on conflict do nothing;

-- Restaurante
insert into tables(store_id,name,capacity,public_token) select 4,'Mesa '||g,4,'qb-'||g from generate_series(1,20) g;
insert into kds(store_id,name,code,is_default) values (4,'Cocina','QBC',true);
insert into menus(store_id,name,is_active) values (4,'Carta de prueba',true);
insert into menu_sections(menu_id,store_id,name,sort_order) select id,4,'Sección '||g,g from menus, generate_series(1,3) g where name='Carta de prueba';
insert into menu_section_items(menu_section_id,product_id,sort_order) select s.id,p.id,p.id from menu_sections s, products p where p.sku in ('QB-4-1','QB-4-2','QB-PL-1','QB-PL-2');
insert into promotions(store_id,name,type,value,scope,start_date,state,is_auto_apply) select s,'Promo '||g,'percentage',5,'product',now()-interval '1 day','active',true from unnest(array[3,4]) s, generate_series(1,3) g;
insert into promotion_products(promotion_id,product_id) select pr.id,p.id from promotions pr join products p on p.store_id=pr.store_id and p.sku like 'QB-_-3_';

-- Historia: 13 ventas por tienda, tres de ellas de 20 líneas
create temp table h as select s,g,case when g>10 then 20 else 1+g%3 end n from unnest(array[3,4]) s, generate_series(1,13) g;
insert into orders(store_id,order_number,customer_id,state,channel,delivery_type,payment_form,currency,subtotal_amount,tax_amount,grand_total,total_paid,remaining_balance,created_at,updated_at,completed_at)
 select s,'QBH'||s||'-'||g,(select min(id) from users where username like 'qb-cli%'),'finished','pos','direct_delivery','1','COP',n*10000,n*1900,n*11900,n*11900,0,now()-(g||' hours')::interval,now(),now() from h order by s,g;
insert into order_items(order_id,product_id,product_name,quantity,unit_price,total_price,tax_rate,tax_amount_item,cost_price,inventory_committed,item_type)
 select o.id,p.id,p.name,1,10000,10000,0.19,1900,5000,true,'physical' from h join orders o on o.order_number='QBH'||h.s||'-'||h.g cross join lateral generate_series(1,h.n) k join products p on p.sku='QB-'||h.s||'-'||k order by o.id,k;
insert into order_item_taxes(order_item_id,tax_name,tax_rate,tax_amount,tax_type) select i.id,'IVA',0.19,1900,'iva' from order_items i;
insert into payments(order_id,store_payment_method_id,amount,state,transaction_id,paid_at,created_at) select o.id,(select min(id) from store_payment_methods where store_id=o.store_id),o.grand_total,'succeeded','QB'||o.id,o.created_at,o.created_at from orders o where o.order_number like 'QBH%';
insert into cash_register_movements(session_id,store_id,user_id,type,amount,payment_method,order_id,payment_id) select (select min(id) from cash_register_sessions where store_id=o.store_id),o.store_id,2,'sale',o.grand_total,'cash',o.id,p.id from orders o join payments p on p.order_id=o.id where o.order_number like 'QBH%';
insert into invoices(organization_id,store_id,invoice_number,invoice_type,status,order_id,customer_id,subtotal_amount,tax_amount,total_amount,currency,resolution_id,cufe,issue_date,created_at,accepted_at,accounting_entity_id,fiscal_document_type,transmission_status,dian_status)
 select 2,o.store_id,'F'||o.store_id||o.id,'sales_invoice','accepted',o.id,o.customer_id,o.subtotal_amount,o.tax_amount,o.grand_total,'COP',(select id from invoice_resolutions r where r.store_id=o.store_id),'c'||o.id,o.created_at,o.created_at,o.created_at,ent.id,'sales_invoice','accepted','accepted' from orders o join ent on ent.store_id=o.store_id where o.order_number like 'QBH%-11';
insert into refunds(order_id,amount,state,reason,created_at,processed_at) select id,1000,'completed','x',created_at,created_at from orders where order_number like 'QBH%-12';
insert into refund_items(refund_id,order_item_id,quantity,refund_amount) select r.id,(select min(id) from order_items i where i.order_id=r.order_id),1,1000 from refunds r;
insert into order_events(store_id,organization_id,order_id,event_type,actor_source,created_at) select store_id,2,id,t,'system',created_at from orders, unnest(array['order_created','payment_registered']) t where order_number like 'QBH%';
insert into kitchen_tickets(store_id,order_id,status,fired_at,created_at,kds_id,daily_number,business_date) select 4,o.id,'pending',now(),now(),(select id from kds where code='QBC'),o.id,current_date from orders o where o.order_number in ('QBH4-1','QBH4-2');
insert into kitchen_ticket_items(kitchen_ticket_id,order_item_id,product_id,quantity,status) select t.id,i.id,i.product_id,i.quantity,'pending' from kitchen_tickets t join order_items i on i.order_id=t.order_id;
commit;
