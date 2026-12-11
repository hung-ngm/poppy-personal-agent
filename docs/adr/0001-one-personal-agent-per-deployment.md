# One Personal Agent per deployment

One deployment serves many app users, and Poppy 1.0 requires every User of a Personal Agent to share one `client_id`. A deployment is therefore one Personal Agent, and each app user gets a random Company User ID per Company that is stored and never derived from personal data. We rejected one Personal Agent per app user because a Company accepts or rejects agents by `client_id`, so every new app user would need fresh acceptance and a separate set of keys and identity documents.
