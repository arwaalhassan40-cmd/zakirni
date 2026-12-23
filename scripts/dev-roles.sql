-- للتطوير المحلي فقط. في الإنتاج استعمل كلمات سر قوية.
CREATE ROLE api_login  LOGIN PASSWORD 'dev' IN ROLE zakkirni_api;
CREATE ROLE auth_login LOGIN PASSWORD 'dev' IN ROLE zakkirni_auth;
CREATE ROLE admin_login LOGIN PASSWORD 'dev' IN ROLE zakkirni_admin;
CREATE ROLE push_login LOGIN PASSWORD 'dev' IN ROLE zakkirni_push;
