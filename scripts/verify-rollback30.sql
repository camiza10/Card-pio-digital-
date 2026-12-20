-- Sonda de instalação em base vazia. Somente dados de teste em uma subtransação
-- que SEMPRE é revertida. Não usa a sequência de pedidos, RPC, HTTP ou credenciais.
DO $probe$
DECLARE
  store_id uuid:=gen_random_uuid();
  category uuid:=gen_random_uuid();
  product uuid:=gen_random_uuid();
  customer uuid:=gen_random_uuid();
  sale uuid:=gen_random_uuid();
  k text:='m30-'||gen_random_uuid()::text;
  visible_count integer;
BEGIN
 IF EXISTS(SELECT FROM public.establishments) OR EXISTS(SELECT FROM public.orders) THEN
   RAISE EXCEPTION 'EXPECTED_EMPTY_STORE';
 END IF;
 BEGIN
  INSERT INTO public.establishments(id,slug,name,phone,whatsapp,address_street,address_number,address_neighborhood,address_zip,is_open_override)
    VALUES (store_id,k,'Ensaio M30','00000000000','00000000000','Teste','0','Teste','00000000',false);
  INSERT INTO public.categories(id,establishment_id,slug,name) VALUES(category,store_id,k,'Teste');
  INSERT INTO public.products(id,establishment_id,category_id,name,description,base_price_cents)
    VALUES(product,store_id,category,'Calabresa','Ensaio',5600);
  UPDATE public.products SET base_price_cents=5690 WHERE id=product;
  INSERT INTO public.customers(id,establishment_id,full_name,phone,whatsapp_opt_in)
    VALUES(customer,store_id,'Teste M30','00000000000',false);
  INSERT INTO public.orders(id,establishment_id,order_number,public_code,idempotency_key,customer_id,fulfillment_type,subtotal_cents,total_cents,payment_method)
    VALUES(sale,store_id,1,k,k,customer,'pickup',5690,5690,'cash');
  BEGIN
   INSERT INTO public.orders(establishment_id,order_number,public_code,idempotency_key,customer_id,fulfillment_type,subtotal_cents,total_cents,payment_method)
     VALUES(store_id,2,k||'-2',k,customer,'pickup',5690,5690,'cash');
   RAISE EXCEPTION 'NO_IDEMPOTENCY';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  INSERT INTO public.order_items(order_id,product_id,product_name,quantity,unit_price_cents,line_total_cents)
    SELECT sale,id,name,1,base_price_cents,base_price_cents FROM public.products WHERE id=product;
  INSERT INTO public.payments(order_id,payment_method,amount_cents) VALUES(sale,'cash',5690);
  INSERT INTO public.order_notification_events(id,establishment_id,order_id,public_code,event_type,channel,dedup_key,status)
    VALUES(k,store_id::text,sale::text,k,'order_created','sse',k,'pending');
  IF NOT EXISTS(SELECT FROM public.orders o JOIN public.payments p ON p.order_id=o.id
    JOIN public.order_items i ON i.order_id=o.id JOIN public.order_notification_events e ON e.order_id=o.id::text
    WHERE o.id=sale AND i.line_total_cents=p.amount_cents AND p.amount_cents=o.total_cents AND p.status='pending')
    THEN RAISE EXCEPTION 'MISSING_SALE_PARTS'; END IF;
  BEGIN
    SET LOCAL ROLE anon;
    PERFORM id FROM public.orders;
    RAISE EXCEPTION 'ANON_ORDER_ACCESS';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  SET LOCAL ROLE authenticated;
  SELECT count(*) INTO visible_count FROM public.orders;
  IF visible_count<>0 THEN RAISE EXCEPTION 'RLS_EXPOSED_ORDER'; END IF;
  RAISE EXCEPTION USING ERRCODE='Z0300', MESSAGE='M30_ROLLBACK';
 EXCEPTION WHEN SQLSTATE 'Z0300' THEN
   IF SQLERRM<>'M30_ROLLBACK' THEN RAISE; END IF;
 END;
 IF EXISTS(SELECT FROM public.orders WHERE id=sale) OR EXISTS(SELECT FROM public.establishments WHERE id=store_id)
    OR EXISTS(SELECT FROM public.order_notification_events WHERE id=k) THEN RAISE EXCEPTION 'ROLLBACK_FAILED'; END IF;
END $probe$;
SELECT 'M30_ROLLBACK_OK' AS probe, (SELECT count(*) FROM public.orders) AS orders,
       (SELECT count(*) FROM public.payments) AS payments,
       (SELECT count(*) FROM public.order_notification_events) AS events,
       (SELECT count(*) FROM public.establishments) AS stores;
