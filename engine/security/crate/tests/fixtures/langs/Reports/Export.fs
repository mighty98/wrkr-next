module Reports.Export

open System.Data.SqlClient

let ordersFor (conn: SqlConnection) (customer: string) =
    use cmd = new SqlCommand(sprintf "SELECT * FROM orders WHERE customer = '%s'" customer, conn)
    cmd.ExecuteReader()

let ordersSafe (conn: SqlConnection) (customer: string) =
    use cmd = new SqlCommand("SELECT * FROM orders WHERE customer = @c", conn)
    cmd.Parameters.AddWithValue("@c", customer) |> ignore
    cmd.ExecuteReader()
