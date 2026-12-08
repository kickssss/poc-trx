-- Lets the app DB user poll performance_schema.data_locks (test synchronization + diagnostics).
-- Runs at first container init (as root, after MYSQL_USER is created). On an already-initialized
-- volume apply manually: docker exec -i poc-trx-mysql mysql -uroot -p"$MYSQL_ROOT_PASSWORD" < db/grants.sql
GRANT SELECT ON performance_schema.data_locks TO 'ledger'@'%';
