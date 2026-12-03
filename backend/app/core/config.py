from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(extra="ignore")

    app_name: str = "PettyConf Backend"
    debug: bool = False
    database_url: str


settings = Settings()
