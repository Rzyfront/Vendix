-- QUI-1492 · La tienda 4 del recorrido de fidelidad, con nombres inventados.
begin;
update organizations set onboarding=true;
update stores set onboarding=true;
update stores set name='Café de Prueba' where id=4;
update products set name='Limonada de prueba', base_price=5000 where sku='QB-4-1';
update products set name='Hamburguesa de prueba', base_price=15000 where sku='QB-4-2';
-- Un toque agrega el producto: sin extras ni impuesto en estos dos.
delete from product_option_group_assignments where product_id in (select id from products where sku in ('QB-4-1','QB-4-2'));
delete from product_tax_assignments where product_id in (select id from products where sku in ('QB-4-1','QB-4-2'));
update store_settings set settings = settings
  || '{"fiscal_status":{"invoicing":{"state":"INACTIVE"},"accounting":{"state":"ACTIVE"},"payroll":{"state":"INACTIVE"}}}'
  || '{"branding":{"name":"Café de Prueba","primary_color":"#2F6F4E","secondary_color":"#1F4D36","accent_color":"#B45309","background_color":"#F4F4F4","surface_color":"#FFFFFF","text_color":"#222222","text_secondary_color":"#555555","text_muted_color":"#777777"}}'
  || '{"ecommerce":{"enabled":true,"general":{"store_available":true},"inicio":{"titulo":"Café de Prueba","colores":{"primary_color":"#2F6F4E","secondary_color":"#1F4D36","accent_color":"#B45309"}}}}'
  || jsonb_build_object('restaurant', coalesce(settings->'restaurant','{}') || '{"qr_scan_behavior":"open_tab"}')
 where store_id=4;
insert into domain_settings(hostname,organization_id,store_id,app_type,domain_type,is_primary,status,ssl_status,ownership,config) values
 ('cafe-prueba.vendix.com',2,4,'STORE_ECOMMERCE','ecommerce',true,'active','issued','vendix_subdomain','{}');
update users set main_store_id=4 where email='owner@techsolutions.co';
update user_settings set app_type='STORE_ADMIN' where user_id=(select id from users where email='owner@techsolutions.co');
-- El panel sigue el tema del equipo: así la prueba fotografía claro y oscuro.
update user_settings set config = jsonb_set(config, '{preferences}', coalesce(config->'preferences','{}') || '{"theme_mode":"system"}')
 where user_id in (select id from users where email in ('owner@techsolutions.co','admin@vendix.online'));
commit;
