-- One shared breaker so every worker pauses when the model provider is erroring.

CREATE TABLE provider_breaker (
    id int PRIMARY KEY,
    consecutive_failures int NOT NULL DEFAULT 0,
    open_until timestamptz,
    CONSTRAINT provider_breaker_singleton CHECK (id = 1)
);

INSERT INTO provider_breaker (id, consecutive_failures, open_until)
VALUES (1, 0, NULL);
