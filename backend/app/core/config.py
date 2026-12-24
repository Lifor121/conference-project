from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(extra="ignore")

    app_name: str = "PettyConf Backend"
    debug: bool = False
    database_url: str

    s3_endpoint_url: str = "http://garage:3900"
    s3_region: str = "garage"
    s3_bucket: str = "pettyconf-chat"
    s3_access_key_id: str = "GK000000000000000000000001"
    s3_secret_access_key: str = "0000000000000000000000000000000000000000000000000000000000000001"

    garage_admin_url: str = "http://garage:3903"
    garage_admin_token: str = ""

    chat_max_file_size_bytes: int = 26_214_400
    chat_max_files_per_message: int = 5

    media_server_url: str = ""
    internal_api_secret: str = ""


settings = Settings()
