require "sinatra/base"
require "sinatra/namespace"

class App < Sinatra::Base
  register Sinatra::Namespace

  get "/" do
    "hello"
  end

  namespace "/api" do
    get "/items/:id" do
      json id: params[:id]
    end

    post "/items" do
      status 201
    end
  end
end
