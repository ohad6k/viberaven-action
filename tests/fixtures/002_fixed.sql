CREATE FUNCTION public.credit(x int) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  UPDATE public.accounts SET balance = balance + x WHERE id = 1;
END $$;
