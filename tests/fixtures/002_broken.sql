CREATE FUNCTION public.credit(x int) RETURNS void LANGUAGE plpgsql AS $$
DECLARE previous int;
BEGIN
  SELECT balance INTO previous FROM public.accounts WHERE id = 1;
  UPDATE public.accounts SET balance = previous + x WHERE id = 1;
END $$;
