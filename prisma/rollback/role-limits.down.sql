-- role-limits.sql を戻す(接続数の制限とロール単位のタイムアウトを解除)。冪等。
ALTER ROLE talmo_app CONNECTION LIMIT -1;
ALTER ROLE talmo_app RESET statement_timeout;
ALTER ROLE talmo_app RESET lock_timeout;
ALTER ROLE talmo_app RESET idle_in_transaction_session_timeout;
ALTER ROLE talmo_batch CONNECTION LIMIT -1;
ALTER ROLE talmo_batch RESET statement_timeout;
ALTER ROLE talmo_batch RESET lock_timeout;
ALTER ROLE talmo_batch RESET idle_in_transaction_session_timeout;
