-- Runs only on the first initialization of this project's PostgreSQL volume.
-- Keep the database administrator credential out of the application container.
\getenv tasks_db_password TASKS_DB_PASSWORD
CREATE ROLE tasks LOGIN PASSWORD :'tasks_db_password'
    NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
CREATE DATABASE tasks OWNER tasks;
